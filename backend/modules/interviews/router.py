"""Transport-only interview endpoints; all access goes through InterviewService."""
from typing import Annotated
from fastapi import APIRouter, Depends, Request
from backend.core.http import current_user, read_body, response
from .dependencies import get_interview_service
from .service import InterviewService
from .domain.validation import validate_create, validate_mutation

router = APIRouter(prefix="/api/interviews", tags=["interviews"])
Service = Annotated[InterviewService, Depends(get_interview_service)]
User = Annotated[dict, Depends(current_user)]


@router.get("")
async def interviews(user: User, service: Service):
    return response({"sessions": await service.list(user)})


@router.post("", openapi_extra={"requestBody": {"required": True, "content": {"application/json": {
    "schema": {"type": "object", "required": ["problemId", "requestId"], "properties": {"problemId": {"type": "string"}, "requestId": {"type": "string", "format": "uuid"}, "model": {"type": "object", "required": ["provider", "id"]}, "timeMode": {"type": "string", "enum": ["timed", "unlimited"], "default": "timed"}}},
    "example": {"problemId": "simple-url-shortener", "requestId": "e859229a-a226-42b2-8dd0-c8223764ba51", "model": {"provider": "chatgpt", "id": "gpt-6-astra"}, "timeMode": "timed"}
}}}})
async def create(request: Request, user: User, service: Service):
    session, inserted = await service.create(user, validate_create(await read_body(request)))
    return response(service.present(session), 201 if inserted else 200)


@router.get("/{id}")
async def interview(id: str, user: User, service: Service):
    return response(service.present(await service.get(id, user)))


@router.get("/{id}/poll")
async def poll(id: str, user: User, service: Service):
    return response(await service.poll(id, user))


@router.post("/{id}", openapi_extra={"requestBody": {"required": True, "content": {"application/json": {
    "schema": {"type": "object", "required": ["action", "version", "requestId"]}, "examples": {"answer": {"value": {"action": "answer", "version": 0, "requestId": "399f9a71-e3eb-4adc-8e03-ef2a72fb11b5", "text": "읽기와 쓰기 비율을 확인하고 싶습니다."}}}
}}}})
async def update(id: str, request: Request, user: User, service: Service):
    session = await service.update(id, user, validate_mutation(await read_body(request)))
    return response(service.present(session))


@router.delete("/{id}")
async def remove(id: str, user: User, service: Service):
    await service.remove(id, user)
    return response({"ok": True})
