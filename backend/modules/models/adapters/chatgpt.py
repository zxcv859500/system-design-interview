"""Responses-compatible transport for the loopback ChatGPT plan bridge."""
import asyncio
import json
import math
import re
from collections.abc import AsyncIterator
from urllib.parse import urlsplit

import httpx

from backend.core.errors import ProviderError
from backend.core.json import js_stringify, js_trim, utf16_len
from backend.modules.models.ports import GenerationRequest, OutputPolicy

TIMEOUT_SECONDS = 15
STATUSES = {"queued", "in_progress", "completed", "failed", "cancelled", "incomplete"}


def _record(value) -> dict:
    return value if isinstance(value, dict) else {}


FAILURES = {
    "LOCAL_AUTH_REQUIRED": ("PLAN_CONNECTION_REQUIRED", "화면 위에서 ChatGPT 플랜을 연결한 뒤 다시 시도해 주세요. API 크레딧으로 자동 전환하지 않습니다."),
    "subscription_sharing_usage_limit_exceeded": ("PLAN_LIMIT_REACHED", "연결한 ChatGPT 플랜 또는 이 앱의 사용 한도에 도달했습니다. ChatGPT 사용량 설정을 확인해 주세요."),
    "subscription_sharing_usage_unavailable": ("PLAN_UNAVAILABLE", "ChatGPT 플랜 사용 가능 여부를 확인하지 못했습니다. 잠시 후 다시 시도해 주세요."),
    "subscription_sharing_user_unavailable": ("PLAN_UNAVAILABLE", "ChatGPT 플랜 사용 가능 여부를 확인하지 못했습니다. 잠시 후 다시 시도해 주세요."),
    "subscription_sharing_user_not_eligible": ("PLAN_NOT_ELIGIBLE", "선택한 계정이나 워크스페이스에서 ChatGPT 플랜 연결을 사용할 수 없습니다."),
    "subscription_sharing_not_eligible": ("PLAN_NOT_ELIGIBLE", "선택한 계정이나 워크스페이스에서 ChatGPT 플랜 연결을 사용할 수 없습니다."),
    "subscription_sharing_invalid_user": ("PLAN_PERMISSION_ERROR", "ChatGPT 플랜 사용 권한을 확인하지 못했습니다. 연결한 계정과 앱 권한을 확인해 주세요."),
    "chatpass_v2_scope_not_authorized": ("PLAN_PERMISSION_ERROR", "ChatGPT 플랜 사용 권한을 확인하지 못했습니다. 연결한 계정과 앱 권한을 확인해 주세요."),
    "chatpass_v2_invalid_authorization_context": ("PLAN_PERMISSION_ERROR", "ChatGPT 플랜 사용 권한을 확인하지 못했습니다. 연결한 계정과 앱 권한을 확인해 주세요."),
    "subscription_sharing_unsupported_capability": ("PLAN_REQUEST_UNSUPPORTED", "ChatGPT 플랜 연결에서 지원하지 않는 요청입니다. 앱의 모델 요청 설정을 확인해야 합니다."),
    "subscription_sharing_route_not_supported": ("PLAN_REQUEST_UNSUPPORTED", "ChatGPT 플랜 연결에서 지원하지 않는 요청입니다. 앱의 모델 요청 설정을 확인해야 합니다."),
    "LOCAL_RESPONSE_INVALID": ("PLAN_RESPONSE_INVALID", "AI 응답 형식을 확인하지 못했습니다. 저장된 답변은 유지되며 앱의 응답 처리를 확인해야 합니다."),
    "LOCAL_PROVIDER_ERROR": ("PLAN_PROVIDER_ERROR", "ChatGPT 플랜 요청을 처리하지 못했습니다. 기존 답변은 저장되어 있습니다. 연결 상태를 확인해 주세요."),
    "LOCAL_PROCESS_RESTARTED": ("PLAN_RESPONSE_INTERRUPTED", "로컬 서버 또는 AI 응답 연결이 중단되었습니다. 저장된 답변으로 다시 시도할 수 있으며 플랜 사용량이 추가로 차감될 수 있습니다."),
    "LOCAL_RESPONSE_INTERRUPTED": ("PLAN_RESPONSE_INTERRUPTED", "로컬 서버 또는 AI 응답 연결이 중단되었습니다. 저장된 답변으로 다시 시도할 수 있으며 플랜 사용량이 추가로 차감될 수 있습니다."),
    "LOCAL_OUTPUT_TOO_LARGE": ("PLAN_RESPONSE_LIMIT", "AI 응답이 처리 시간 또는 크기 한도를 넘었습니다. 기존 답변은 저장되어 있습니다."),
    "LOCAL_TIMEOUT": ("PLAN_RESPONSE_LIMIT", "AI 응답이 처리 시간 또는 크기 한도를 넘었습니다. 기존 답변은 저장되어 있습니다."),
    "rate_limit_exceeded": ("RATE_LIMITED", "모델 요청이 잠시 몰렸습니다. 잠시 후 다시 시도해 주세요."),
    "model_not_found": ("MODEL_ACCESS_DENIED", "현재 연결에서 선택한 모델을 사용할 수 없습니다. 계정의 모델 접근 권한을 확인해 주세요."),
    "model_access_denied": ("MODEL_ACCESS_DENIED", "현재 연결에서 선택한 모델을 사용할 수 없습니다. 계정의 모델 접근 권한을 확인해 주세요."),
    "LOCAL_MODEL_NOT_AVAILABLE": ("MODEL_ACCESS_DENIED", "현재 계정에서 선택한 모델을 사용할 수 없습니다. 모델 목록을 새로고침해 주세요."),
    "permission_denied": ("MODEL_ACCESS_DENIED", "현재 연결에서 GPT-6 Astra를 사용할 수 없습니다. 계정의 모델 접근 권한을 확인해 주세요."),
    "server_error": ("PROVIDER_UNAVAILABLE", "모델 서비스에서 일시적인 오류가 발생했습니다. 기존 답변은 저장되어 있습니다. 잠시 후 다시 시도해 주세요."),
}
for _code in ("insufficient_quota", "billing_hard_limit_reached", "credit_balance_exhausted"):
    FAILURES[_code] = FAILURES["subscription_sharing_usage_limit_exceeded"]
FAILURES["invalid_api_key"] = ("PLAN_CONNECTION_REQUIRED", "로컬 ChatGPT 연결 인증을 확인하지 못했습니다. 연결한 플랜을 확인한 뒤 다시 시도해 주세요.")


def _known_failure(code):
    return FAILURES.get(code) if isinstance(code, str) else None


def _finite_number(value) -> bool:
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return False
    try:
        return math.isfinite(value)
    except OverflowError:
        return False


def _tokens(value) -> int:
    return int(value) if _finite_number(value) and value >= 0 and value == int(value) else 0


def _normalized(raw, output_limit: OutputPolicy, creating: bool = False) -> dict:
    data = _record(raw)
    if not isinstance(data.get("id"), str) or not data["id"] or not isinstance(data.get("status"), str) or data["status"] not in STATUSES:
        raise ProviderError("INVALID_RESPONSE", "모델 응답 상태를 확인할 수 없습니다. 잠시 후 다시 확인해 주세요.", creating)
    content = []
    for item in data.get("output", []) if isinstance(data.get("output"), list) else []:
        item = _record(item)
        if item.get("type") == "message" and item.get("role") == "assistant" and isinstance(item.get("content"), list):
            content.extend(_record(part) for part in item["content"])
    text = "\n".join(item["text"] for item in content if item.get("type") == "output_text" and isinstance(item.get("text"), str))
    usage = _record(data.get("usage"))
    completed_at = data.get("completed_at")
    result = {
        "id": data["id"], "status": data["status"], "text": text,
        "completedAt": completed_at * 1000 if _finite_number(completed_at) and completed_at >= 0 else None,
        "usage": {"inputTokens": _tokens(usage.get("input_tokens")), "outputTokens": _tokens(usage.get("output_tokens"))},
    }
    oversized = utf16_len(js_stringify(text) if output_limit.json_encoded else text) > output_limit.max_chars
    if oversized:
        result.update(status="failed", text="", error="OUTPUT_TOO_LARGE: 모델 응답이 허용 길이를 넘었습니다. 기존 기록은 보존됩니다. 다시 시도해 주세요.")
    elif any(item.get("type") == "refusal" for item in content):
        result.update(status="failed", error="MODEL_REFUSAL: 모델이 이 요청에 답변하지 못했습니다. 질문을 조정한 뒤 다시 시도해 주세요.")
    elif result["status"] == "completed" and not js_trim(text):
        result.update(status="failed", error="EMPTY_RESPONSE: 모델이 답변을 생성하지 못했습니다. 다시 시도해 주세요.")
    elif result["status"] == "failed":
        code = _record(data.get("error")).get("code")
        failure = _known_failure(code)
        result["error"] = f"{failure[0]} ({code}): {failure[1]}" if failure else "GENERATION_FAILED: 모델 작업이 완료되지 못했습니다. 기존 답변은 저장되어 있습니다."
    elif result["status"] == "incomplete":
        result["error"] = "INCOMPLETE_RESPONSE: 모델 응답이 끝까지 생성되지 않았습니다. 완성된 답변으로 저장하지 않았습니다."
    elif result["status"] == "cancelled":
        result["error"] = "RESPONSE_CANCELLED: 모델 작업이 취소되었습니다."
    return result


def _response_path(response_id: str) -> str:
    if not isinstance(response_id, str) or not re.fullmatch(r"resp_[A-Za-z0-9_-]{1,190}", response_id):
        raise ProviderError("INVALID_RESPONSE_ID", "모델 응답 식별자를 확인할 수 없습니다.")
    return f"/responses/{response_id}"


class Provider:
    def __init__(self, base_url: str, secret: str, *, transport: httpx.AsyncBaseTransport | None = None):
        try:
            parsed = urlsplit(base_url)
            port = parsed.port
            valid = (isinstance(base_url, str) and port is not None and 1 <= port <= 65535
                     and base_url == f"http://127.0.0.1:{port}/__local-ai/v1")
        except (TypeError, ValueError):
            valid = False
        if not valid:
            raise ProviderError("INVALID_LOCAL_BASE_URL", "로컬 AI 연결 주소를 확인해 주세요.")
        if not isinstance(secret, str) or not secret.strip():
            raise ProviderError("MISSING_LOCAL_BRIDGE_SECRET", "로컬 ChatGPT 연결 서버를 다시 시작해 주세요.")
        self.base_url = base_url
        self._secret = secret
        self._client = httpx.AsyncClient(timeout=TIMEOUT_SECONDS, trust_env=False, follow_redirects=False, transport=transport)

    async def _request(self, path: str, method: str = "GET", body=None):
        creating = path == "/responses" and method == "POST"
        try:
            async with asyncio.timeout(TIMEOUT_SECONDS):
                response = await self._client.request(
                    method, self.base_url + path,
                    headers={"Authorization": f"Bearer {self._secret}", "Content-Type": "application/json"},
                    content=None if body is None else js_stringify(body).encode("utf-8"),
                )
        except Exception:
            message = ("모델 요청의 접수 여부를 확인하지 못했습니다. 중복 호출을 피하기 위해 자동 재시도하지 않습니다. 상태를 확인한 뒤 다시 시도해 주세요."
                       if creating else "모델 응답을 확인하지 못했습니다. 잠시 후 다시 확인해 주세요.")
            raise ProviderError("PROVIDER_CONNECTION_FAILED", message, creating) from None
        try:
            raw = response.json()
        except ValueError:
            if response.is_success:
                raise ProviderError("INVALID_RESPONSE", "모델 응답 형식을 확인할 수 없습니다. 잠시 후 상태를 다시 확인해 주세요.", creating) from None
            raw = {}
        if not response.is_success:
            code = _record(_record(raw).get("error")).get("code")
            failure = _known_failure(code)
            outcome_unknown = creating and (response.status_code >= 500 or response.status_code == 408)
            if failure:
                raise ProviderError(failure[0], failure[1], outcome_unknown)
            if response.status_code == 429:
                raise ProviderError("RATE_LIMITED", "모델 요청이 잠시 몰렸습니다. 잠시 후 다시 시도해 주세요.")
            if response.status_code == 401:
                raise ProviderError("PLAN_CONNECTION_REQUIRED", "로컬 ChatGPT 연결 인증을 확인하지 못했습니다. 연결한 플랜을 확인한 뒤 다시 시도해 주세요.")
            if response.status_code == 403:
                raise ProviderError("MODEL_ACCESS_DENIED", "현재 연결에서 선택한 모델을 사용할 수 없습니다. 계정의 모델 접근 권한을 확인해 주세요.")
            if response.status_code == 404 and not creating:
                raise ProviderError("RESPONSE_NOT_FOUND", "모델 응답을 찾을 수 없거나 보관 기간이 끝났습니다. 기존 면접 기록은 보존됩니다.")
            raise ProviderError("PROVIDER_REQUEST_FAILED", "모델 요청을 처리하지 못했습니다. 잠시 후 상태를 확인해 주세요.", outcome_unknown)
        return raw

    async def submit_response(self, request: GenerationRequest) -> dict:
        return _normalized(await self._request("/responses", "POST", request.payload), request.output_limit, True)

    async def list_models(self) -> dict:
        return await self._request("/models")

    async def retrieve_response(self, response_id: str, output_limit: OutputPolicy) -> dict:
        return _normalized(await self._request(_response_path(response_id)), output_limit)

    async def stream_response(self, response_id: str, output_limit: OutputPolicy) -> AsyncIterator[dict]:
        """Subscribe to the local bridge's upstream token stream, replaying a safe snapshot on reconnect."""
        path = _response_path(response_id) + "/events"
        deadline = asyncio.get_running_loop().time() + 10 * 60
        while True:
            data, event = [], ""
            try:
                async with asyncio.timeout(max(1, deadline - asyncio.get_running_loop().time())):
                    async with self._client.stream(
                        "GET", self.base_url + path,
                        headers={"Authorization": f"Bearer {self._secret}", "Accept": "text/event-stream"},
                    ) as response:
                        if not response.is_success:
                            raw = await response.aread()
                            try:
                                body = response.json() if raw else {}
                            except ValueError:
                                body = {}
                            code = _record(_record(body).get("error")).get("code")
                            if response.status_code == 404:
                                raise ProviderError("RESPONSE_NOT_FOUND", "모델 응답을 찾을 수 없거나 보관 기간이 끝났습니다. 기존 면접 기록은 보존됩니다.")
                            failure = _known_failure(code)
                            if failure:
                                raise ProviderError(failure[0], failure[1])
                            raise ProviderError("PROVIDER_CONNECTION_FAILED", "모델 응답 스트림을 연결하지 못했습니다. 잠시 후 다시 연결해 주세요.")
                        async for line in response.aiter_lines():
                            if not line:
                                if data:
                                    try:
                                        value = json.loads("\n".join(data))
                                    except ValueError:
                                        raise ProviderError("INVALID_RESPONSE", "모델 응답 스트림 형식을 확인하지 못했습니다.") from None
                                    if event in ("snapshot", "delta"):
                                        yield {"type": event, **value}
                                    elif event == "complete":
                                        result = await self.retrieve_response(response_id, output_limit)
                                        yield {"type": "result", "result": result}
                                        return
                                data, event = [], ""
                            elif line.startswith("event:"):
                                event = line[6:].strip()
                            elif line.startswith("data:"):
                                data.append(line[5:].lstrip())
            except ProviderError:
                raise
            except TimeoutError:
                raise ProviderError("PROVIDER_TIMEOUT", "모델 응답이 10분 안에 완료되지 않았습니다. 다시 연결해 확인해 주세요.") from None
            except (httpx.HTTPError, OSError):
                if asyncio.get_running_loop().time() >= deadline:
                    raise ProviderError("PROVIDER_CONNECTION_FAILED", "모델 응답 스트림 연결이 끊겼습니다. 잠시 후 다시 확인해 주세요.") from None
                await asyncio.sleep(0.2)
            if asyncio.get_running_loop().time() >= deadline:
                raise ProviderError("PROVIDER_TIMEOUT", "모델 응답이 10분 안에 완료되지 않았습니다. 다시 연결해 확인해 주세요.")

    async def cancel_response(self, response_id: str) -> None:
        await self._request(_response_path(response_id) + "/cancel", "POST")

    async def delete_response(self, response_id: str) -> None:
        await self._request(_response_path(response_id), "DELETE")

    async def aclose(self) -> None:
        await self._client.aclose()
