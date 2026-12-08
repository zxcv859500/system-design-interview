"""Composition root wires HTTP, use cases, repositories, and provider adapters."""
from contextlib import asynccontextmanager
import hashlib
import hmac
import os
import re
import time
from fastapi import FastAPI, Request
from fastapi.exceptions import RequestValidationError
from starlette.exceptions import HTTPException
from backend.modules.models.adapters.chatgpt import Provider
from backend.core.errors import ProviderError
from backend.modules.accounts import router as auth
from backend.modules.interviews import router as interviews
from backend.modules.models import router as models
from backend.modules.problems import router as problems
from backend.modules.problems.repository import SQLiteProblemRepository
from backend.modules.problems.seeds import load_seeds
from backend.modules.problems.service import ProblemService
from backend.modules.interviews.requests import InterviewRequests
from backend.core.http import response, session_token
from backend.modules.models.adapters.providers import MultiProvider
from backend.core.migration import DEFAULT_DB_PATH, migrate_legacy_database
from backend.modules.accounts.repository import AccountRepository
from backend.modules.accounts.service import AuthService
from backend.modules.interviews.service import InterviewService
from backend.modules.models.service import ModelService
from backend.modules.interviews.repository import Store
from backend.core.errors import DomainError


def create_app(*, store=None, provider=None, secret=None, clock=None):
    now = clock or (lambda: time.time_ns() // 1_000_000)

    @asynccontextmanager
    async def lifespan(app):
        configured = secret if secret is not None else os.environ.get("SEOLGYE_BACKEND_SECRET", "")
        if not isinstance(configured, str) or len(configured) < 16:
            raise RuntimeError("SEOLGYE_BACKEND_SECRET를 로컬 실행기로 설정해 주세요.")
        app.state.backend_secret = configured.encode()
        if store is None:
            path = os.environ.get("SEOLGYE_DB_PATH", str(DEFAULT_DB_PATH))
            migrate_legacy_database(path, os.environ.get("SEOLGYE_LEGACY_DB_PATH") or None)
            app.state.store = Store(path)
        else:
            app.state.store = store
        catalog = SQLiteProblemRepository(app.state.store.path)
        catalog.synchronize(load_seeds())
        app.state.problems = ProblemService(catalog)
        owned_provider = provider is None
        app.state.provider = provider if provider is not None else MultiProvider(Provider(
            os.environ.get("LOCAL_AI_BASE_URL", "http://127.0.0.1:5173/__local-ai/v1"), os.environ.get("LOCAL_AI_BRIDGE_SECRET", "")), app.state.store.path.parent / "providers")
        app.state.models = ModelService(app.state.provider)
        app.state.auth = AuthService(AccountRepository(app.state.store.path), models=app.state.models)
        app.state.interviews = InterviewService(app.state.store, app.state.provider, app.state.models, app.state.auth, now,
                                               app.state.problems, InterviewRequests(catalog))
        try:
            yield
        finally:
            if owned_provider:
                await app.state.provider.aclose()

    app = FastAPI(title="설계면접 API", lifespan=lifespan, redoc_url=None)

    @app.middleware("http")
    async def authenticate(request: Request, call_next):
        peer = request.client.host if request.client else ""
        supplied = request.headers.getlist("x-seolgye-backend-secret")
        expected = getattr(app.state, "backend_secret", b"")
        loopback = peer in {"127.0.0.1", "::1", "::ffff:127.0.0.1"}
        challenges = request.headers.getlist("x-seolgye-health-challenge")
        if (loopback and expected and not supplied and request.method == "GET" and request.url.path == "/health" and len(challenges) == 1 and re.fullmatch(r"[0-9a-fA-F]{64}", challenges[0])):
            return response({"proof": hmac.new(expected, challenges[0].encode("ascii"), hashlib.sha256).hexdigest()})
        if not loopback or not expected or len(supplied) != 1 or not hmac.compare_digest(supplied[0].encode(), expected):
            return response({"error": "로컬 앱을 통해 접속해 주세요."}, 401)
        request.state.user = app.state.auth.current_user(session_token(request))
        public = request.url.path in {"/health", "/api/auth/session", "/api/auth/login", "/api/auth/register", "/api/auth/setup", "/api/auth/logout"}
        if not public and request.state.user is None:
            return response({"error": "로그인한 뒤 이용해 주세요."}, 401)
        return await call_next(request)

    @app.exception_handler(DomainError)
    async def domain_error(_request, error):
        return response({"error": error.message}, error.status)

    @app.exception_handler(ProviderError)
    async def provider_error(_request, error):
        return response({"error": str(error), "code": error.code}, 502)

    @app.exception_handler(RequestValidationError)
    async def validation_error(_request, _error):
        return response({"error": "입력 형식 또는 허용 길이를 확인해 주세요."}, 400)

    @app.exception_handler(HTTPException)
    async def http_error(_request, error):
        return response({"error": "요청 경로 또는 메서드를 확인해 주세요."}, error.status_code)

    @app.exception_handler(Exception)
    async def unexpected_error(_request, _error):
        return response({"error": "요청을 처리하지 못했습니다. 잠시 후 다시 시도해 주세요."}, 500)

    @app.get("/health", include_in_schema=False)
    async def health():
        return response({"ok": True})

    app.include_router(problems.router)
    app.include_router(auth.router)
    app.include_router(models.router)
    app.include_router(interviews.router)
    return app
