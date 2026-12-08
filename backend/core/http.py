import json
import re
from fastapi import Request
from fastapi.responses import Response
from backend.core.errors import DomainError
from backend.core.json import js_stringify

SESSION_COOKIE = "__seolgye_session"
BODY_LIMIT = 200_000


def response(data, status=200):
    return Response(js_stringify(data), status_code=status, media_type="application/json", headers={"Cache-Control": "no-store"})


async def read_body(request: Request):
    if request.headers.get("content-type", "").split(";", 1)[0].strip().lower() != "application/json":
        raise DomainError(415, "JSON 요청이 필요합니다.")
    chunks, size = [], 0
    async for chunk in request.stream():
        size += len(chunk)
        if size > BODY_LIMIT:
            raise DomainError(413, "입력 크기 제한을 초과했습니다.")
        chunks.append(chunk)
    def reject_constant(_):
        raise ValueError("Invalid JSON number")
    try:
        return json.loads(b"".join(chunks).decode("utf-8"), parse_constant=reject_constant)
    except (UnicodeDecodeError, ValueError):
        raise DomainError(400, "잘못된 JSON 요청입니다.") from None


def session_token(request: Request):
    values = [part.strip().split("=", 1)[1] for part in request.headers.get("cookie", "").split(";") if part.strip().startswith(SESSION_COOKIE + "=")]
    return values[0] if len(values) == 1 and re.fullmatch(r"[A-Za-z0-9_-]{32,128}", values[0]) else None


def current_user(request: Request):
    user = getattr(request.state, "user", None)
    if user is None:
        raise DomainError(401, "로그인한 뒤 이용해 주세요.")
    return user


def is_server_browser(request: Request):
    return request.headers.getlist("x-seolgye-admin") == ["1"]


def require_server_admin(request: Request):
    user = current_user(request)
    if user["role"] != "admin" or not is_server_browser(request):
        raise DomainError(403, "모델 연결은 서버 컴퓨터의 관리자 계정에서 관리해 주세요.")
    return user


def signed_in_response(user, token):
    result = response({"user": user})
    result.set_cookie(SESSION_COOKIE, token, max_age=7 * 24 * 3600, httponly=True, samesite="lax", path="/")
    return result
