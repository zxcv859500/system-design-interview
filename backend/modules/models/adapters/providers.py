"""Server-owned provider connections and durable, bounded native API jobs.

Keys are accepted only by the loopback administration API. They are never included
in catalogs, jobs, prompts, browser responses, or exception messages.
"""
from __future__ import annotations

import asyncio
import json
from copy import deepcopy
from dataclasses import asdict
import json
import os
from pathlib import Path
import re
import stat
import time
from uuid import uuid4

import httpx

from .chatgpt import _normalized, _tokens
from backend.core.errors import ProviderError
from backend.core.json import js_stringify, utf16_len
from backend.modules.models.domain import MODEL_ID_LIMITS
from backend.modules.models.ports import GenerationRequest, OutputPolicy

PROVIDERS = {"anthropic": "Claude", "gemini": "Gemini", "openrouter": "OpenRouter"}
MODEL_ID = re.compile(r"[A-Za-z0-9][A-Za-z0-9._-]*\Z")
OPENROUTER_MODEL_ID = re.compile(r"[A-Za-z0-9][A-Za-z0-9._-]*(?:/[A-Za-z0-9][A-Za-z0-9._-]*)+(?::[A-Za-z0-9][A-Za-z0-9._-]*)?\Z")
RESPONSE_ID = re.compile(r"resp_external_[0-9a-f]{32}\Z")
CACHE_SECONDS = 300
REQUEST_SECONDS = 600
MAX_RESPONSE_BYTES = 2_000_000
MAX_CATALOG_BYTES = 8_000_000
MAX_CATALOG_MODELS = 2000
ANTHROPIC_VERSION = "2026-10-21"


def _error(code: str, message: str, unknown=False):
    return ProviderError(code, f"{code}: {message}", unknown)


def _private_directory(path: Path):
    if path.is_symlink():
        raise ValueError("Provider storage must not be a symbolic link")
    path.mkdir(mode=0o700, parents=True, exist_ok=True)
    info = path.lstat()
    if not stat.S_ISDIR(info.st_mode) or info.st_uid != os.getuid():
        raise ValueError("Unsafe provider storage directory")
    os.chmod(path, 0o700)


def _read_private(path: Path):
    try:
        descriptor = os.open(path, os.O_RDONLY | os.O_NOFOLLOW)
    except FileNotFoundError:
        return None
    with os.fdopen(descriptor, "rb") as file:
        info = os.fstat(file.fileno())
        if (not stat.S_ISREG(info.st_mode) or info.st_nlink != 1 or info.st_uid != os.getuid()
                or info.st_mode & 0o077 or info.st_size > MAX_RESPONSE_BYTES):
            raise ValueError("Unsafe provider storage file")
        return json.loads(file.read())


def _write_private(path: Path, value):
    if path.is_symlink():
        raise ValueError("Unsafe provider storage file")
    temporary = path.parent / f".{uuid4().hex}.tmp"
    try:
        descriptor = os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
        with os.fdopen(descriptor, "w", encoding="utf-8") as file:
            file.write(js_stringify(value))
            file.flush()
            os.fsync(file.fileno())
        os.replace(temporary, path)
    finally:
        temporary.unlink(missing_ok=True)


def _key(value):
    if not isinstance(value, str) or not 12 <= len(value) <= 4096 or any(ord(c) < 33 or ord(c) > 126 for c in value):
        raise _error("PROVIDER_KEY_INVALID", "API 키 형식을 확인해 주세요.")
    return value


def _model_id(provider, value):
    pattern = OPENROUTER_MODEL_ID if provider == "openrouter" else MODEL_ID
    return isinstance(value, str) and len(value) <= MODEL_ID_LIMITS[provider] and bool(pattern.fullmatch(value))


def _context_window_tokens(model):
    if not isinstance(model, dict):
        return None
    for field in ("contextWindowTokens", "context_length", "inputTokenLimit", "context_window", "max_input_tokens"):
        value = model.get(field)
        if type(value) is int and 1_000 <= value <= 2_000_000:
            return value
    return None


def _schema_for_anthropic(value):
    """Keep backend validation authoritative for constraints Anthropic cannot decode."""
    if isinstance(value, list):
        return [_schema_for_anthropic(item) for item in value]
    if not isinstance(value, dict):
        return value
    unsupported = {"minimum", "maximum", "exclusiveMinimum", "exclusiveMaximum", "multipleOf",
                   "minLength", "maxLength", "minItems", "maxItems"}
    transformed = {key: _schema_for_anthropic(item) for key, item in value.items() if key not in unsupported}
    bounds = {key: value[key] for key in unsupported if key in value}
    if bounds:
        transformed["description"] = (str(transformed.get("description", "")) + " Constraints: " + js_stringify(bounds)).strip()
    if value.get("type") == "object":
        transformed["additionalProperties"] = False
    return transformed


def _native_request(provider: str, request: dict, *, streaming=False):
    text = "\n".join(part["text"] for item in request["input"] for part in item["content"] if part["type"] == "input_text")
    schema = request.get("text", {}).get("format", {}).get("schema")
    if provider == "anthropic":
        body = {"model": request["model"], "max_tokens": request["max_output_tokens"],
                "system": request["instructions"], "messages": [{"role": "user", "content": text}], "stream": streaming}
        if schema:
            body["output_config"] = {"format": {"type": "json_schema", "schema": _schema_for_anthropic(schema)}}
        return "https://api.anthropic.com/v1/messages", body
    if provider == "openrouter":
        body = {"model": request["model"], "max_tokens": request["max_output_tokens"], "stream": streaming,
                "messages": [{"role": "system", "content": request["instructions"]}, {"role": "user", "content": text}],
                "provider": {"require_parameters": True, "allow_fallbacks": False}}
        if streaming:
            body["stream_options"] = {"include_usage": True}
        if schema:
            body["response_format"] = {"type": "json_schema", "json_schema": {
                "name": request["text"]["format"].get("name", "structured_response"),
                "strict": True, "schema": _schema_for_anthropic(schema)}}
        return "https://openrouter.ai/api/v1/chat/completions", body
    body = {"systemInstruction": {"parts": [{"text": request["instructions"]}]},
            "contents": [{"role": "user", "parts": [{"text": text}]}],
            "generationConfig": {"maxOutputTokens": request["max_output_tokens"], "candidateCount": 1}}
    if schema:
        body["generationConfig"].update(responseMimeType="application/json", responseJsonSchema=deepcopy(schema))
    method = "streamGenerateContent?alt=sse" if streaming else "generateContent"
    return f"https://generativelanguage.googleapis.com/v1beta/models/{request['model']}:{method}", body


async def _sse_json(response):
    data = []
    async for line in response.aiter_lines():
        if not line:
            if data:
                value = "\n".join(data)
                data = []
                if value == "[DONE]":
                    yield {"_streamDone": True}
                else:
                    try:
                        yield json.loads(value)
                    except ValueError:
                        raise _error("PROVIDER_RESPONSE_INVALID", "제공자 스트림 응답 형식을 확인하지 못했습니다.") from None
        elif line.startswith("data:"):
            data.append(line[5:].lstrip())
    if data:
        value = "\n".join(data)
        if value == "[DONE]":
            yield {"_streamDone": True}
        else:
            try:
                yield json.loads(value)
            except ValueError:
                raise _error("PROVIDER_RESPONSE_INVALID", "제공자 스트림 응답 형식을 확인하지 못했습니다.") from None


def _native_result(provider: str, identifier: str, raw: dict, output_limit: OutputPolicy):
    refusal = False
    if provider == "anthropic":
        parts = raw.get("content")
        if not isinstance(parts, list):
            raise _error("PROVIDER_RESPONSE_INVALID", "Claude 응답 형식을 확인하지 못했습니다.")
        text = "\n".join(part["text"] for part in parts if isinstance(part, dict) and part.get("type") == "text" and isinstance(part.get("text"), str))
        reason = raw.get("stop_reason")
        refusal = reason == "refusal"
        status = "completed" if reason in ("end_turn", "stop_sequence", "refusal") else "incomplete"
        usage = raw.get("usage") if isinstance(raw.get("usage"), dict) else {}
        inputs = sum(_tokens(usage.get(key)) for key in ("input_tokens", "cache_creation_input_tokens", "cache_read_input_tokens"))
        outputs = _tokens(usage.get("output_tokens"))
    elif provider == "openrouter":
        if isinstance(raw.get("error"), dict):
            code = raw["error"].get("code")
            if code in (401, 403):
                raise _error("PROVIDER_AUTH_REQUIRED", "OpenRouter API 키 또는 모델 권한을 서버에서 확인해 주세요.")
            if code in (402, 429):
                raise _error("PROVIDER_LIMIT_REACHED", "OpenRouter API 사용량·잔액·요청 한도를 확인해 주세요.")
            raise _error("PROVIDER_REQUEST_FAILED", "OpenRouter 요청을 처리하지 못했습니다. 모델과 연결 상태를 확인해 주세요.")
        choices = raw.get("choices")
        if not isinstance(choices, list) or len(choices) != 1 or not isinstance(choices[0], dict):
            raise _error("PROVIDER_RESPONSE_INVALID", "OpenRouter 응답 형식을 확인하지 못했습니다.")
        choice = choices[0]
        message = choice.get("message")
        if not isinstance(message, dict):
            raise _error("PROVIDER_RESPONSE_INVALID", "OpenRouter 응답 형식을 확인하지 못했습니다.")
        reason = choice.get("finish_reason")
        refusal = bool(message.get("refusal")) or reason == "content_filter"
        status = "completed" if reason == "stop" or refusal else "incomplete"
        if message.get("tool_calls"):
            status = "incomplete"
        text = message.get("content") if isinstance(message.get("content"), str) else ""
        usage = raw.get("usage") if isinstance(raw.get("usage"), dict) else {}
        inputs = _tokens(usage.get("prompt_tokens"))
        outputs = _tokens(usage.get("completion_tokens"))
    else:
        candidates = raw.get("candidates")
        blocked = isinstance(raw.get("promptFeedback"), dict) and bool(raw["promptFeedback"].get("blockReason"))
        if not blocked and (not isinstance(candidates, list) or len(candidates) != 1 or not isinstance(candidates[0], dict)):
            raise _error("PROVIDER_RESPONSE_INVALID", "Gemini 응답 형식을 확인하지 못했습니다.")
        candidate = candidates[0] if isinstance(candidates, list) and candidates else {}
        reason = candidate.get("finishReason")
        refusal = blocked or reason in {"SAFETY", "RECITATION", "BLOCKLIST", "PROHIBITED_CONTENT", "SPII", "IMAGE_SAFETY"}
        status = "completed" if reason == "STOP" or refusal else "incomplete"
        parts = (candidate.get("content") or {}).get("parts", [])
        text = "\n".join(part["text"] for part in parts if isinstance(part, dict) and isinstance(part.get("text"), str) and not part.get("thought"))
        usage = raw.get("usageMetadata") if isinstance(raw.get("usageMetadata"), dict) else {}
        inputs = _tokens(usage.get("promptTokenCount"))
        outputs = _tokens(usage.get("candidatesTokenCount")) + _tokens(usage.get("thoughtsTokenCount"))
    content = [{"type": "refusal"}] if refusal else [{"type": "output_text", "text": text}]
    return _normalized({"id": identifier, "status": status, "completed_at": time.time(),
                        "output": [{"type": "message", "role": "assistant", "content": content}],
                        "usage": {"input_tokens": inputs, "output_tokens": outputs}}, output_limit)


class MultiProvider:
    def __init__(self, chatgpt, directory, *, transport=None):
        self.chatgpt = chatgpt
        self.directory = Path(directory).absolute()
        _private_directory(self.directory)
        self.job_directory = self.directory / "jobs"
        _private_directory(self.job_directory)
        self._keys, self._cache, self._jobs, self._tasks = {}, {}, {}, {}
        self._partials, self._listeners = {}, {}
        self._locks = {provider: asyncio.Lock() for provider in PROVIDERS}
        self._closed = False
        self._client = httpx.AsyncClient(transport=transport, trust_env=False, follow_redirects=False,
                                        timeout=httpx.Timeout(REQUEST_SECONDS, connect=15, write=30, pool=15))
        for provider in PROVIDERS:
            stored = _read_private(self.directory / f"{provider}.json")
            if stored is not None:
                if not isinstance(stored, dict) or set(stored) != {"version", "apiKey"} or stored["version"] != 1:
                    raise ValueError("Invalid provider credential storage")
                self._keys[provider] = _key(stored["apiKey"])
        for file in self.job_directory.glob("resp_external_*.json"):
            if not RESPONSE_ID.fullmatch(file.stem):
                continue
            record = _read_private(file)
            if not isinstance(record, dict) or record.get("provider") not in PROVIDERS or not isinstance(record.get("result"), dict) or record["result"].get("id") != file.stem:
                raise ValueError("Invalid provider response storage")
            policy = record.get("output_limit")
            if policy is not None:
                if not isinstance(policy, dict) or set(policy) != {"max_chars", "json_encoded"}:
                    raise ValueError("Invalid provider output policy storage")
                OutputPolicy(**policy)
            migrated = "output_limit" not in record or "kind" in record
            record["output_limit"] = policy
            record.pop("kind", None)
            self._jobs[file.stem] = record
            if record["result"].get("status") in ("queued", "in_progress"):
                record["result"] = self._failed(file.stem, "PROVIDER_RESTARTED: 서버가 재시작되어 응답을 확인할 수 없습니다. 기존 답변으로 다시 시도해 주세요.")
                migrated = True
            if migrated:
                self._persist(file.stem)

    def _persist(self, identifier):
        _write_private(self.job_directory / f"{identifier}.json", self._jobs[identifier])

    @staticmethod
    def _failed(identifier, error, status="failed"):
        return {"id": identifier, "status": status, "text": "", "completedAt": int(time.time() * 1000),
                "usage": {"inputTokens": 0, "outputTokens": 0}, "error": error}

    @staticmethod
    def _headers(provider, key):
        if provider == "openrouter":
            return {"Authorization": f"Bearer {key}"}
        return ({"x-api-key": key, "anthropic-version": ANTHROPIC_VERSION} if provider == "anthropic"
                else {"x-goog-api-key": key})

    async def _request(self, provider, key, method, url, *, body=None, params=None, timeout=REQUEST_SECONDS,
                       response_limit=MAX_RESPONSE_BYTES):
        try:
            async with asyncio.timeout(timeout):
                async with self._client.stream(method, url, headers=self._headers(provider, key), json=body, params=params) as response:
                    if not response.is_success:
                        if response.status_code in (401, 403):
                            raise _error("PROVIDER_AUTH_REQUIRED", f"{PROVIDERS[provider]} API 키 또는 모델 권한을 서버에서 확인해 주세요.")
                        if response.status_code in (402, 429):
                            raise _error("PROVIDER_LIMIT_REACHED", f"{PROVIDERS[provider]} API 사용량·잔액·요청 한도를 확인해 주세요.")
                        if response.status_code == 404:
                            raise _error("MODEL_UNAVAILABLE", "선택한 모델을 사용할 수 없습니다. 모델 목록을 새로고침해 주세요.")
                        raise _error("PROVIDER_REQUEST_FAILED", f"{PROVIDERS[provider]} 요청을 처리하지 못했습니다. 모델과 연결 상태를 확인해 주세요.", method == "POST" and response.status_code >= 500)
                    chunks, size = [], 0
                    async for chunk in response.aiter_bytes():
                        size += len(chunk)
                        if size > response_limit:
                            raise _error("PROVIDER_RESPONSE_LIMIT", "제공자 응답이 허용 크기를 넘었습니다.")
                        chunks.append(chunk)
                    data = json.loads(b"".join(chunks))
                    if not isinstance(data, dict):
                        raise ValueError("Invalid response")
                    return data
        except ProviderError:
            raise
        except (TimeoutError, httpx.HTTPError):
            raise _error("PROVIDER_CONNECTION_FAILED", f"{PROVIDERS[provider]} 연결이 중단되었습니다. 접수 여부가 불확실하여 자동 재시도하지 않습니다.", method == "POST") from None
        except (ValueError, TypeError):
            raise _error("PROVIDER_RESPONSE_INVALID", "제공자 응답 형식을 확인하지 못했습니다.", method == "POST") from None

    async def _models(self, provider, key):
        cached = self._cache.get(provider)
        if cached and cached[0] == key and time.monotonic() - cached[1] < CACHE_SECONDS:
            return deepcopy(cached[2])
        if provider == "openrouter":
            # Model catalogs may be public; authenticate independently before saving a key.
            verified = await self._request(provider, key, "GET", "https://openrouter.ai/api/v1/key", timeout=10)
            if not isinstance(verified.get("data"), dict):
                raise _error("PROVIDER_RESPONSE_INVALID", "OpenRouter API 키 확인 응답을 확인하지 못했습니다.")
        models, cursor, cursors = [], None, set()
        for _ in range(10):
            if provider == "anthropic":
                raw = await self._request(provider, key, "GET", "https://api.anthropic.com/v1/models",
                                          params={"limit": 100, **({"after_id": cursor} if cursor else {})}, timeout=10)
                items = raw.get("data")
                cursor = raw.get("last_id") if raw.get("has_more") else None
            elif provider == "openrouter":
                raw = await self._request(provider, key, "GET", "https://openrouter.ai/api/v1/models/user",
                                          timeout=15, response_limit=MAX_CATALOG_BYTES)
                items, cursor = raw.get("data"), None
            else:
                raw = await self._request(provider, key, "GET", "https://generativelanguage.googleapis.com/v1beta/models",
                                          params={"pageSize": 100, **({"pageToken": cursor} if cursor else {})}, timeout=10)
                items = raw.get("models")
                cursor = raw.get("nextPageToken")
            if not isinstance(items, list):
                raise _error("PROVIDER_RESPONSE_INVALID", "모델 목록 형식을 확인하지 못했습니다.")
            if len(items) > MAX_CATALOG_MODELS:
                raise _error("PROVIDER_RESPONSE_LIMIT", "모델 목록의 허용 크기를 넘었습니다.")
            for item in items:
                if not isinstance(item, dict):
                    continue
                identifier = item.get("id") if provider in ("anthropic", "openrouter") else str(item.get("name", "")).removeprefix("models/")
                if not _model_id(provider, identifier):
                    continue
                if provider == "anthropic":
                    capabilities = item.get("capabilities") if isinstance(item.get("capabilities"), dict) else {}
                    structured = capabilities.get("structured_outputs") if isinstance(capabilities.get("structured_outputs"), dict) else {}
                    if not identifier.startswith("claude-") or structured.get("supported") is False:
                        continue
                    if item.get("lifecycle") in ("retired", "inactive"):
                        continue
                    name = item.get("display_name")
                elif provider == "openrouter":
                    architecture = item.get("architecture") if isinstance(item.get("architecture"), dict) else {}
                    inputs, outputs = architecture.get("input_modalities"), architecture.get("output_modalities")
                    parameters, endpoints = item.get("supported_parameters"), item.get("endpoints")
                    if (not isinstance(inputs, list) or "text" not in inputs
                            or not isinstance(outputs, list) or "text" not in outputs
                            or not isinstance(parameters, list) or "response_format" not in parameters or "structured_outputs" not in parameters
                            or (endpoints is not None and (not isinstance(endpoints, list) or "/api/v1/chat/completions" not in endpoints))
                            or identifier.startswith("openrouter/")):
                        continue
                    name = item.get("name")
                else:
                    methods = item.get("supportedGenerationMethods")
                    if (not identifier.startswith("gemini-") or not isinstance(methods, list) or "generateContent" not in methods
                            or re.search(r"(?:^|-)(?:image|audio|tts|live|embedding|robotics|computer-use)(?:-|$)", identifier)):
                        continue
                    name = item.get("displayName")
                model = {"id": identifier, "name": name[:160] if isinstance(name, str) and name.strip() else identifier}
                context_window = _context_window_tokens(item)
                if context_window is not None:
                    model["contextWindowTokens"] = context_window
                models.append(model)
            if not cursor:
                break
            if not isinstance(cursor, str) or len(cursor) > 1000 or cursor in cursors:
                raise _error("PROVIDER_RESPONSE_INVALID", "모델 목록 페이지를 확인하지 못했습니다.")
            cursors.add(cursor)
        else:
            raise _error("PROVIDER_RESPONSE_LIMIT", "모델 목록의 허용 크기를 넘었습니다.")
        models = list({model["id"]: model for model in models}.values())
        if self._keys.get(provider) == key:
            self._cache[provider] = (key, time.monotonic(), deepcopy(models))
        return models

    async def _status(self, provider):
        key = self._keys.get(provider)
        status = {"id": provider, "name": PROVIDERS[provider], "connected": bool(key), "models": []}
        if key:
            try:
                models = await self._models(provider, key)
                if self._keys.get(provider) == key:
                    status["models"] = models
                else:
                    status["connected"] = False
            except ProviderError as error:
                status["error"] = str(error)
        return status

    async def _chatgpt_status(self):
        try:
            catalog = await self.chatgpt.list_models()
            models = []
            for item in catalog.get("models", []):
                if not isinstance(item, dict) or not _model_id("chatgpt", item.get("id")) or not isinstance(item.get("name"), str):
                    continue
                model = {"id": item["id"], "name": item["name"]}
                context_window = _context_window_tokens(item)
                if context_window is not None:
                    model["contextWindowTokens"] = context_window
                models.append(model)
            gpt = {"id": "chatgpt", "name": "ChatGPT", "connected": catalog.get("connected") is True,
                   "models": models}
            if catalog.get("error"):
                gpt["error"] = "ChatGPT 모델 목록을 확인하지 못했습니다. 서버의 플랜 연결을 확인해 주세요."
        except Exception:
            gpt = {"id": "chatgpt", "name": "ChatGPT", "connected": False, "models": [],
                   "error": "ChatGPT 모델 목록을 확인하지 못했습니다. 서버의 플랜 연결을 확인해 주세요."}
        return gpt

    async def catalog(self):
        return await asyncio.gather(self._chatgpt_status(), *(self._status(provider) for provider in PROVIDERS))

    async def connect(self, provider, api_key):
        if provider not in PROVIDERS:
            raise _error("PROVIDER_INVALID", "지원하지 않는 제공자입니다.")
        key = _key(api_key)
        async with self._locks[provider]:
            models = await self._models(provider, key)
            if not models:
                raise _error("MODEL_UNAVAILABLE", "이 연결에서 면접에 사용할 수 있는 모델을 찾지 못했습니다.")
            _write_private(self.directory / f"{provider}.json", {"version": 1, "apiKey": key})
            self._keys[provider] = key
            self._cache[provider] = (key, time.monotonic(), models)
        return {"id": provider, "name": PROVIDERS[provider], "connected": True, "models": deepcopy(models)}

    async def disconnect(self, provider):
        if provider not in PROVIDERS:
            raise _error("PROVIDER_INVALID", "지원하지 않는 제공자입니다.")
        async with self._locks[provider]:
            (self.directory / f"{provider}.json").unlink(missing_ok=True)
            self._keys.pop(provider, None)
            self._cache.pop(provider, None)
            for identifier, record in list(self._jobs.items()):
                if record["provider"] == provider and record["result"]["status"] in ("queued", "in_progress"):
                    await self.cancel_response(identifier)
        return {"id": provider, "name": PROVIDERS[provider], "connected": False, "models": []}

    async def ensure_model(self, selection):
        if not isinstance(selection, dict) or selection.get("provider") not in {"chatgpt", *PROVIDERS} or not _model_id(selection["provider"], selection.get("id")):
            raise _error("MODEL_INVALID", "모델 선택을 확인해 주세요.")
        entry = await self._chatgpt_status() if selection["provider"] == "chatgpt" else await self._status(selection["provider"])
        if not entry["connected"]:
            raise _error("PROVIDER_AUTH_REQUIRED", "서버에서 선택한 제공자를 먼저 연결해 주세요.")
        model = next((item for item in entry["models"] if item["id"] == selection["id"]), None)
        if model is None:
            raise _error("MODEL_UNAVAILABLE", "선택한 모델을 사용할 수 없습니다. 모델 목록을 새로고침해 주세요.")
        return {"provider": selection["provider"], **model}

    async def submit_response(self, request: GenerationRequest):
        selection = request.selection
        if selection.get("provider") == "chatgpt":
            return await self.chatgpt.submit_response(request)
        selected = await self.ensure_model(selection)
        provider = selected["provider"]
        async with self._locks[provider]:
            if self._closed or not self._keys.get(provider):
                raise _error("PROVIDER_AUTH_REQUIRED", "서버에서 제공자 연결을 확인해 주세요.")
            if sum(not task.done() for task in self._tasks.values()) >= 3:
                raise _error("PROVIDER_BUSY", "동시에 처리할 수 있는 AI 요청 3개가 진행 중입니다. 잠시 후 다시 시도해 주세요.")
            payload = deepcopy(request.payload)
            payload["model"] = selected["id"]
            identifier = f"resp_external_{uuid4().hex}"
            pending = {"id": identifier, "status": "queued", "text": "", "completedAt": None,
                       "usage": {"inputTokens": 0, "outputTokens": 0}}
            self._jobs[identifier] = {"provider": provider, "output_limit": asdict(request.output_limit), "result": pending}
            self._partials[identifier] = ""
            self._listeners[identifier] = set()
            self._persist(identifier)
            task = asyncio.create_task(self._generate(identifier, provider, self._keys[provider], payload, request.output_limit))
            self._tasks[identifier] = task
            task.add_done_callback(lambda _: self._tasks.pop(identifier, None))
            return deepcopy(pending)

    def _publish(self, identifier, event):
        for listener in self._listeners.get(identifier, set()):
            listener.put_nowait(event)

    async def _stream_native(self, provider, key, payload):
        url, body = _native_request(provider, payload, streaming=True)
        if provider == "anthropic":
            raw = {"content": [], "stop_reason": None, "usage": {}}
        elif provider == "openrouter":
            raw = {"choices": [{"message": {"role": "assistant", "content": ""}, "finish_reason": None}], "usage": {}}
        else:
            raw = {"candidates": [{"content": {"parts": []}, "finishReason": None}], "usageMetadata": {}}
        completed = False
        try:
            async with asyncio.timeout(REQUEST_SECONDS):
                async with self._client.stream("POST", url, headers=self._headers(provider, key), json=body) as response:
                    if not response.is_success:
                        raw_error = await response.aread()
                        try:
                            data = json.loads(raw_error)
                        except (ValueError, TypeError):
                            data = {}
                        error = data.get("error") if isinstance(data, dict) else None
                        if response.status_code in (401, 403):
                            raise _error("PROVIDER_AUTH_REQUIRED", f"{PROVIDERS[provider]} API 키 또는 모델 권한을 서버에서 확인해 주세요.")
                        if response.status_code in (402, 429):
                            raise _error("PROVIDER_LIMIT_REACHED", f"{PROVIDERS[provider]} API 사용량·잔액·요청 한도를 확인해 주세요.")
                        if response.status_code == 404:
                            raise _error("MODEL_UNAVAILABLE", "선택한 모델을 사용할 수 없습니다. 모델 목록을 새로고침해 주세요.")
                        code = error.get("code") if isinstance(error, dict) else None
                        message = "요청을 처리하지 못했습니다. 모델과 연결 상태를 확인해 주세요."
                        if isinstance(code, str) and code in {"context_length_exceeded", "invalid_request_error"}:
                            message = "면접 자료가 제공자의 입력 제한을 넘었습니다. 설계 메모나 대화 길이를 줄여 주세요."
                        raise _error("PROVIDER_REQUEST_FAILED", f"{PROVIDERS[provider]} {message}", response.status_code >= 500)
                    async for event in _sse_json(response):
                        if not isinstance(event, dict):
                            raise _error("PROVIDER_RESPONSE_INVALID", "제공자 스트림 응답 형식을 확인하지 못했습니다.")
                        if event.get("_streamDone") is True:
                            if provider == "openrouter":
                                completed = True
                            continue
                        if provider == "anthropic":
                            kind = event.get("type")
                            if kind == "message_start":
                                raw["usage"].update((event.get("message") or {}).get("usage") or {})
                            elif kind == "content_block_delta":
                                delta = event.get("delta") or {}
                                text = delta.get("text") if delta.get("type") == "text_delta" else None
                                if isinstance(text, str) and text:
                                    raw["content"].append({"type": "text", "text": text})
                                    yield {"type": "delta", "text": text}
                            elif kind == "message_delta":
                                delta = event.get("delta") or {}
                                raw["stop_reason"] = delta.get("stop_reason") or raw["stop_reason"]
                                raw["usage"].update(event.get("usage") or {})
                            elif kind == "message_stop":
                                completed = True
                            elif kind == "error":
                                raise _error("PROVIDER_REQUEST_FAILED", "Claude 스트림 요청을 처리하지 못했습니다.")
                        elif provider == "openrouter":
                            if isinstance(event.get("error"), dict):
                                raise _error("PROVIDER_REQUEST_FAILED", "OpenRouter 스트림 요청을 처리하지 못했습니다.")
                            choices = event.get("choices")
                            if isinstance(choices, list) and choices and isinstance(choices[0], dict):
                                choice = choices[0]
                                delta = choice.get("delta") if isinstance(choice.get("delta"), dict) else {}
                                text = delta.get("content")
                                if isinstance(text, str) and text:
                                    raw["choices"][0]["message"]["content"] += text
                                    yield {"type": "delta", "text": text}
                                if delta.get("refusal"):
                                    raw["choices"][0]["message"]["refusal"] = True
                                if isinstance(choice.get("finish_reason"), str):
                                    raw["choices"][0]["finish_reason"] = choice["finish_reason"]
                            if isinstance(event.get("usage"), dict):
                                raw["usage"].update(event["usage"])
                            if event.get("done") is True:
                                completed = True
                        else:
                            if isinstance(event.get("promptFeedback"), dict):
                                raw["promptFeedback"] = event["promptFeedback"]
                            candidates = event.get("candidates")
                            if isinstance(candidates, list) and candidates and isinstance(candidates[0], dict):
                                candidate = candidates[0]
                                for part in (candidate.get("content") or {}).get("parts", []):
                                    if isinstance(part, dict) and isinstance(part.get("text"), str) and not part.get("thought"):
                                        raw["candidates"][0]["content"]["parts"].append(part)
                                        if part["text"]:
                                            yield {"type": "delta", "text": part["text"]}
                                if isinstance(candidate.get("finishReason"), str):
                                    raw["candidates"][0]["finishReason"] = candidate["finishReason"]
                                    completed = True
                            if isinstance(event.get("usageMetadata"), dict):
                                raw["usageMetadata"].update(event["usageMetadata"])
            if not completed:
                raise _error("PROVIDER_RESPONSE_INVALID", "제공자 스트림이 완료 신호 없이 종료되었습니다.")
            yield {"type": "raw", "value": raw}
        except ProviderError:
            raise
        except (TimeoutError, httpx.HTTPError):
            raise _error("PROVIDER_CONNECTION_FAILED", f"{PROVIDERS[provider]} 스트림 연결이 중단되었습니다. 다시 시도해 주세요.", True) from None
        except (ValueError, TypeError):
            raise _error("PROVIDER_RESPONSE_INVALID", "제공자 스트림 응답 형식을 확인하지 못했습니다.") from None

    async def _generate(self, identifier, provider, key, payload, output_limit):
        try:
            record = self._jobs.get(identifier)
            if record:
                record["result"].update(status="in_progress")
            raw = None
            async for item in self._stream_native(provider, key, payload):
                if item["type"] == "delta":
                    partial = self._partials.get(identifier, "") + item["text"]
                    measured = js_stringify(partial) if output_limit.json_encoded else partial
                    if utf16_len(measured) > output_limit.max_chars:
                        raise _error("PROVIDER_RESPONSE_LIMIT", "제공자 응답이 허용 길이를 넘었습니다.")
                    self._partials[identifier] = partial
                    self._publish(identifier, item)
                elif item["type"] == "raw":
                    raw = item["value"]
            if raw is None:
                raise _error("PROVIDER_RESPONSE_INVALID", "제공자 스트림이 완료되지 않았습니다.")
            result = _native_result(provider, identifier, raw, output_limit)
        except asyncio.CancelledError:
            return
        except Exception as error:
            result = self._failed(identifier, str(error) if isinstance(error, ProviderError) else "PROVIDER_REQUEST_FAILED: AI 요청을 처리하지 못했습니다. 기존 답변은 보존됩니다.")
        record = self._jobs.get(identifier)
        if record and record["result"]["status"] in ("queued", "in_progress"):
            record["result"] = result
            self._persist(identifier)
        self._publish(identifier, {"type": "result", "result": deepcopy(result)})

    async def stream_response(self, identifier, output_limit: OutputPolicy):
        if not self._external(identifier):
            async for event in self.chatgpt.stream_response(identifier, output_limit):
                yield event
            return
        record = self._jobs.get(identifier)
        if not record:
            raise _error("RESPONSE_NOT_FOUND", "모델 응답을 찾을 수 없습니다. 저장된 답변으로 다시 시도해 주세요.")
        if record["output_limit"] != asdict(output_limit):
            raise _error("INVALID_RESPONSE", "모델 출력 정책을 확인하지 못했습니다.")
        listener = asyncio.Queue()
        self._listeners.setdefault(identifier, set()).add(listener)
        try:
            yield {"type": "snapshot", "text": self._partials.get(identifier, "")}
            current = self._jobs.get(identifier)
            if current is None:
                raise _error("RESPONSE_NOT_FOUND", "모델 응답을 찾을 수 없습니다. 저장된 답변으로 다시 시도해 주세요.")
            if current["result"]["status"] not in ("queued", "in_progress"):
                yield {"type": "result", "result": deepcopy(current["result"])}
                return
            while True:
                event = await listener.get()
                if event.get("type") == "result":
                    yield event
                    return
                yield event
        finally:
            self._listeners.get(identifier, set()).discard(listener)

    def _external(self, identifier):
        if isinstance(identifier, str) and identifier.startswith("resp_external_"):
            if not RESPONSE_ID.fullmatch(identifier):
                raise _error("INVALID_RESPONSE_ID", "모델 응답 식별자를 확인할 수 없습니다.")
            return True
        return False

    async def retrieve_response(self, identifier, output_limit: OutputPolicy):
        if not self._external(identifier):
            return await self.chatgpt.retrieve_response(identifier, output_limit)
        record = self._jobs.get(identifier)
        if not record:
            raise _error("RESPONSE_NOT_FOUND", "모델 응답을 찾을 수 없습니다. 저장된 답변으로 다시 시도해 주세요.")
        if record["output_limit"] is not None and record["output_limit"] != asdict(output_limit):
            raise _error("INVALID_RESPONSE", "모델 출력 정책을 확인하지 못했습니다.")
        result = deepcopy(record["result"])
        # Old completed records predate transport-owned output policies. Recheck
        # against the caller's policy without interpreting their former job kind.
        text = result.get("text", "")
        if utf16_len(js_stringify(text) if output_limit.json_encoded else text) > output_limit.max_chars:
            result.update(status="failed", text="", error="OUTPUT_TOO_LARGE: 모델 응답이 허용 길이를 넘었습니다. 기존 기록은 보존됩니다. 다시 시도해 주세요.")
        return result

    async def cancel_response(self, identifier):
        if not self._external(identifier):
            return await self.chatgpt.cancel_response(identifier)
        record = self._jobs.get(identifier)
        if record and record["result"]["status"] in ("queued", "in_progress"):
            record["result"] = self._failed(identifier, "PROVIDER_CANCELLED: AI 요청이 중단되었습니다. 재시도 시 사용량이 추가로 발생할 수 있습니다.", "cancelled")
            self._persist(identifier)
            self._publish(identifier, {"type": "result", "result": deepcopy(record["result"])})
        task = self._tasks.get(identifier)
        if task:
            task.cancel()
            await asyncio.gather(task, return_exceptions=True)

    async def delete_response(self, identifier):
        if not self._external(identifier):
            return await self.chatgpt.delete_response(identifier)
        await self.cancel_response(identifier)
        self._jobs.pop(identifier, None)
        self._partials.pop(identifier, None)
        self._listeners.pop(identifier, None)
        (self.job_directory / f"{identifier}.json").unlink(missing_ok=True)

    async def aclose(self):
        self._closed = True
        await asyncio.gather(*(self.cancel_response(identifier) for identifier in list(self._tasks)), return_exceptions=True)
        await self._client.aclose()
        await self.chatgpt.aclose()
