from fastapi import APIRouter, Depends, Request
from backend.core.http import current_user, is_server_browser, read_body, require_server_admin, response
from .dependencies import get_model_service
from .service import ModelService

router = APIRouter()


@router.get("/api/models")
async def models(request: Request, service: ModelService = Depends(get_model_service), user: dict = Depends(current_user)):
    catalog = await service.catalog(user)
    return response({**catalog, "canManage": user["role"] == "admin" and is_server_browser(request)})


@router.post("/api/providers/{provider}")
async def connect(provider: str, request: Request, service: ModelService = Depends(get_model_service), user: dict = Depends(require_server_admin)):
    catalog = await service.connect(user, provider, await read_body(request), server_browser=is_server_browser(request))
    return response({**catalog, "canManage": True})


@router.delete("/api/providers/{provider}")
async def disconnect(provider: str, request: Request, service: ModelService = Depends(get_model_service), user: dict = Depends(require_server_admin)):
    catalog = await service.disconnect(user, provider, server_browser=is_server_browser(request))
    return response({**catalog, "canManage": True})
