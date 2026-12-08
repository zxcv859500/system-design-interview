from fastapi import Request
from .service import AuthService


def get_auth_service(request: Request) -> AuthService:
    return request.app.state.auth
