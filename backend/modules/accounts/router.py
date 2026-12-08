"""HTTP account endpoints; services own account and preference operations."""
from typing import Annotated
from fastapi import APIRouter, Depends, Request
from backend.core.http import SESSION_COOKIE, current_user, is_server_browser, read_body, response, session_token, signed_in_response
from backend.core.errors import DomainError
from backend.core.validation import validate_object
from .dependencies import get_auth_service
from .service import AuthService

router = APIRouter(tags=["accounts"])
Auth = Annotated[AuthService, Depends(get_auth_service)]
User = Annotated[dict, Depends(current_user)]


@router.get("/api/auth/session")
async def session(request: Request, service: Auth):
    return response({"user": getattr(request.state, "user", None), "needsSetup": not service.has_users(), "canBootstrap": is_server_browser(request)})


async def credentials(request: Request):
    return validate_object(await read_body(request), {"username", "password"})


@router.post("/api/auth/setup")
async def setup(request: Request, service: Auth):
    if not is_server_browser(request):
        raise DomainError(403, "서버 컴퓨터에서 첫 관리자 계정을 만들어 주세요.")
    data = await credentials(request)
    user, token = service.setup(data["username"], data["password"])
    return signed_in_response(user, token)


@router.post("/api/auth/register")
async def register(request: Request, service: Auth):
    data = await credentials(request)
    user, token = service.register(data["username"], data["password"])
    return signed_in_response(user, token)


@router.post("/api/auth/login")
async def login(request: Request, service: Auth):
    data = await credentials(request)
    user, token = service.login(data["username"], data["password"])
    return signed_in_response(user, token)


@router.post("/api/auth/logout")
async def logout(request: Request, service: Auth):
    service.logout(session_token(request))
    result = response({"ok": True})
    result.delete_cookie(SESSION_COOKIE, path="/", httponly=True, samesite="lax")
    return result


@router.post("/api/preferences")
async def preference(request: Request, user: User, service: Auth):
    data = validate_object(await read_body(request), {"model"})
    updated = await service.choose_preference(user, data["model"])
    return response({"preferredModel": updated["preferredModel"]})
