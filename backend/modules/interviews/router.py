"""Transport-only interview endpoints; all access goes through InterviewService."""
from typing import Annotated
import asyncio
from fastapi import APIRouter, Depends, Request
from fastapi.responses import StreamingResponse
from backend.core.http import current_user, read_body, response
from backend.core.json import js_stringify
from backend.core.errors import ProviderError
from .dependencies import get_interview_service
from .service import InterviewService
from .domain.validation import DomainError, validate_create, validate_mutation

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


@router.get("/{id}/events")
async def events(id: str, user: User, service: Service):
    async def generate():
        stream = service.stream(id, user)
        pending = asyncio.create_task(anext(stream))
        try:
            while True:
                done, _ = await asyncio.wait({pending}, timeout=15)
                if not done:
                    yield ": keep-alive\n\n"
                    continue
                try:
                    event, data = pending.result()
                except StopAsyncIteration:
                    break
                yield f"event: {event}\ndata: {js_stringify(data)}\n\n"
                pending = asyncio.create_task(anext(stream))
        except Exception as error:
            message = str(error) if isinstance(error, (DomainError, ProviderError)) else "실시간 응답을 연결하지 못했습니다. 화면을 새로고침해 다시 확인해 주세요."
            yield f"event: error\ndata: {js_stringify({'message': message})}\n\n"
        finally:
            if not pending.done():
                pending.cancel()
                await asyncio.gather(pending, return_exceptions=True)
            await stream.aclose()

    return StreamingResponse(generate(), media_type="text/event-stream", headers={
        "Cache-Control": "no-cache, no-store", "X-Accel-Buffering": "no", "Connection": "keep-alive",
    })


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
