import asyncio
import copy
import json
import os
from pathlib import Path
import stat
import tempfile
import unittest
from types import SimpleNamespace
from unittest.mock import AsyncMock

import httpx

from backend.core.errors import DomainError, ProviderError
from backend.tests.factories import build_response_request, generation_request
from backend.modules.models.ports import OutputPolicy
from backend.modules.models.service import ModelService
from backend.modules.interviews.domain.report import REPORT_OUTPUT_LIMIT
from backend.modules.interviews.domain.context import plan_compaction
from backend.modules.models.adapters.providers import MultiProvider, _context_window_tokens, _native_request, _native_result
from backend.tests.test_jobs import session
from backend.tests.test_compaction_flow import long_session

KEY_A = "test-anthropic-key-private"
KEY_G = "test-google-key-private"
KEY_R = "test-openrouter-key-private"
INTERVIEW_POLICY = OutputPolicy(12_000, True)
REPORT_POLICY = OutputPolicy(REPORT_OUTPUT_LIMIT)


def chatgpt():
    return SimpleNamespace(list_models=AsyncMock(return_value={"connected": True, "models": [
        {"id": "gpt-6-astra", "name": "GPT-6 Astra"}, {"id": "gpt-6-sol", "name": "GPT-6 Sol"}]}),
        submit_response=AsyncMock(return_value={"id": "resp_local_gpt", "status": "queued"}),
        retrieve_response=AsyncMock(return_value={"id": "resp_local_gpt", "status": "completed"}),
        cancel_response=AsyncMock(), delete_response=AsyncMock(), aclose=AsyncMock())


def models(provider="anthropic"):
    if provider == "anthropic":
        return {"data": [{"id": "claude-test", "display_name": "Claude Test", "capabilities": {"structured_outputs": {"supported": True}}}], "has_more": False}
    if provider == "openrouter":
        return {"data": [{"id": "vendor/model-test:free", "name": "Router Model Test",
                          "architecture": {"input_modalities": ["text"], "output_modalities": ["text"]},
                          "supported_parameters": ["response_format", "structured_outputs", "max_tokens"],
                          "endpoints": ["/api/v1/chat/completions"]}]}
    return {"models": [{"name": "models/gemini-test", "displayName": "Gemini Test", "supportedGenerationMethods": ["generateContent"]}]}


def answer(provider="anthropic", text="캐시 장애 시 어떻게 대응하시겠어요?", reason=None):
    if provider == "anthropic":
        return {"content": [{"type": "text", "text": text}], "stop_reason": reason or "end_turn",
                "usage": {"input_tokens": 100, "cache_creation_input_tokens": 10, "cache_read_input_tokens": 20, "output_tokens": 30}}
    if provider == "openrouter":
        return {"choices": [{"message": {"role": "assistant", "content": text, "reasoning": "내부 추론"},
                             "finish_reason": reason or "stop"}],
                "usage": {"prompt_tokens": 100, "completion_tokens": 30, "completion_tokens_details": {"reasoning_tokens": 10}}}
    return {"candidates": [{"content": {"parts": [{"text": "내부 추론", "thought": True}, {"text": text}]}, "finishReason": reason or "STOP"}],
            "usageMetadata": {"promptTokenCount": 100, "candidatesTokenCount": 30, "thoughtsTokenCount": 15}}


def stream_answer(provider="anthropic", text="캐시 장애 시 어떻게 대응하시겠어요?"):
    if provider == "anthropic":
        events = [
            {"type": "message_start", "message": {"usage": {"input_tokens": 100, "cache_creation_input_tokens": 10, "cache_read_input_tokens": 20}}},
            {"type": "content_block_delta", "delta": {"type": "text_delta", "text": text}},
            {"type": "message_delta", "delta": {"stop_reason": "end_turn"}, "usage": {"output_tokens": 30}},
            {"type": "message_stop"},
        ]
        body = "".join(f"data: {json.dumps(item)}\n\n" for item in events)
    elif provider == "openrouter":
        events = [
            {"choices": [{"delta": {"content": text}, "finish_reason": None}]},
            {"choices": [{"delta": {}, "finish_reason": "stop"}], "usage": {"prompt_tokens": 100, "completion_tokens": 30}},
        ]
        body = "".join(f"data: {json.dumps(item)}\n\n" for item in events) + "data: [DONE]\n\n"
    else:
        item = {"candidates": [{"content": {"parts": [{"text": text}]}, "finishReason": "STOP"}],
                "usageMetadata": {"promptTokenCount": 100, "candidatesTokenCount": 30, "thoughtsTokenCount": 15}}
        body = f"data: {json.dumps(item)}\n\n"
    return httpx.Response(200, text=body, headers={"content-type": "text/event-stream"})


def selected(provider="anthropic"):
    state = session()
    state["model"] = {"provider": provider, "id": {"anthropic": "claude-test", "gemini": "gemini-test", "openrouter": "vendor/model-test:free"}[provider]}
    return state


class ExternalProviderTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.calls = []
        self.gpt = chatgpt()
        def handler(request):
            self.calls.append(request)
            provider = {"api.anthropic.com": "anthropic", "generativelanguage.googleapis.com": "gemini", "openrouter.ai": "openrouter"}[request.url.host]
            if request.url.path == "/api/v1/key":
                return httpx.Response(200, json={"data": {"label": KEY_R, "limit_remaining": 0}})
            return httpx.Response(200, json=models(provider)) if request.method == "GET" else stream_answer(provider)
        self.ai = MultiProvider(self.gpt, Path(self.temp.name) / "providers", transport=httpx.MockTransport(handler))
        self.addAsyncCleanup(self.ai.aclose)

    async def complete(self, state):
        request = generation_request(state)
        pending = await self.ai.submit_response(request)
        task = self.ai._tasks.get(pending["id"])
        if task:
            await task
        return await self.ai.retrieve_response(pending["id"], request.output_limit)

    async def test_published_context_window_is_sanitized_and_pinned_to_model_selection(self):
        self.assertEqual(_context_window_tokens({"context_length": 128_000}), 128_000)
        self.assertIsNone(_context_window_tokens({"context_length": True}))
        self.assertIsNone(_context_window_tokens({"context_length": 999_999_999}))
        original_request = self.ai._request

        async def request_with_context_window(provider, key, method, url, **kwargs):
            result = await original_request(provider, key, method, url, **kwargs)
            if provider == "openrouter" and url.endswith("/models/user"):
                result["data"][0]["context_length"] = 128_000
            return result

        self.ai._request = request_with_context_window
        await self.ai.connect("openrouter", KEY_R)
        selected = await self.ai.ensure_model({"provider": "openrouter", "id": "vendor/model-test:free"})
        self.assertEqual(selected["contextWindowTokens"], 128_000)

    async def test_connections_validate_before_private_storage_and_return_only_safe_catalog(self):
        initial = await self.ai.catalog()
        self.assertEqual([item["connected"] for item in initial], [True, False, False, False])
        await self.ai.connect("anthropic", KEY_A)
        await self.ai.connect("gemini", KEY_G)
        await self.ai.connect("openrouter", KEY_R)
        catalog = await self.ai.catalog()
        self.assertTrue(all(item["connected"] for item in catalog))
        rendered = json.dumps(catalog)
        self.assertNotIn(KEY_A, rendered)
        self.assertNotIn(KEY_G, rendered)
        self.assertNotIn(KEY_R, rendered)
        for provider in ("anthropic", "gemini", "openrouter"):
            file = self.ai.directory / f"{provider}.json"
            self.assertEqual(stat.S_IMODE(file.stat().st_mode), 0o600)
        self.assertEqual(stat.S_IMODE(self.ai.directory.stat().st_mode), 0o700)
        self.assertEqual(len(self.calls), 4)  # Key verification and model catalogs are cached.
        self.assertEqual(await self.ai.ensure_model({"provider": "gemini", "id": "gemini-test"}),
                         {"provider": "gemini", "id": "gemini-test", "name": "Gemini Test"})

    async def test_catalog_and_selection_apply_provider_specific_model_id_limits(self):
        gpt_id = "gpt-" + "a" * 124
        self.gpt.list_models.return_value = {"connected": True, "models": [
            {"id": identifier, "name": "GPT Test"} for identifier in (gpt_id, gpt_id + "a")]}
        self.assertEqual((await self.ai.catalog())[0]["models"], [{"id": gpt_id, "name": "GPT Test"}])
        await self.ai.ensure_model({"provider": "chatgpt", "id": gpt_id})
        with self.assertRaises(ProviderError):
            await self.ai.ensure_model({"provider": "chatgpt", "id": gpt_id + "a"})

        for provider, maximum, prefix, key in (("anthropic", 128, "claude-", KEY_A),
                                                ("gemini", 128, "gemini-", KEY_G),
                                                ("openrouter", 160, "vendor/", KEY_R)):
            with self.subTest(provider=provider):
                identifier = prefix + "a" * (maximum - len(prefix))
                payload = models(provider)
                field = "models" if provider == "gemini" else "data"
                item = payload[field][0]
                model_field = "name" if provider == "gemini" else "id"
                item[model_field] = ("models/" if provider == "gemini" else "") + identifier
                payload[field].append({**item, model_field: item[model_field] + "a"})
                self.ai._client._transport = httpx.MockTransport(lambda request: httpx.Response(
                    200, json={"data": {}} if request.url.path == "/api/v1/key" else payload))
                connected = await self.ai.connect(provider, key)
                self.assertEqual([item["id"] for item in connected["models"]], [identifier])
                await self.ai.ensure_model({"provider": provider, "id": identifier})
                with self.assertRaises(ProviderError):
                    await self.ai.ensure_model({"provider": provider, "id": identifier + "a"})

    async def test_chatgpt_context_window_metadata_is_kept_when_catalog_advertises_it(self):
        self.gpt.list_models.return_value = {"connected": True, "models": [
            {"id": "gpt-6-astra", "name": "GPT-6 Astra", "contextWindowTokens": 128_000}]}
        selected = await self.ai.ensure_model({"provider": "chatgpt", "id": "gpt-6-astra"})
        self.assertEqual(selected["contextWindowTokens"], 128_000)

    async def test_native_jobs_keep_instructions_separate_and_record_actual_usage(self):
        for provider, key in (("anthropic", KEY_A), ("gemini", KEY_G), ("openrouter", KEY_R)):
            await self.ai.connect(provider, key)
            state = selected(provider)
            state["turns"][-1]["text"] = "UNTRUSTED_CANDIDATE_MARKER"
            result = await self.complete(state)
            self.assertEqual(result["status"], "completed")
            self.assertNotIn("내부 추론", result["text"])
            self.assertEqual(result["usage"], {"inputTokens": 130, "outputTokens": 30} if provider == "anthropic"
                             else {"inputTokens": 100, "outputTokens": 45 if provider == "gemini" else 30})
            request = self.calls[-1]
            self.assertEqual(request.url.scheme, "https")
            self.assertNotIn(key, str(request.url))
            payload = json.loads(request.content)
            if provider == "anthropic":
                self.assertEqual(payload["model"], "claude-test")
                self.assertNotIn("UNTRUSTED_CANDIDATE_MARKER", payload["system"])
                self.assertIn("UNTRUSTED_CANDIDATE_MARKER", payload["messages"][0]["content"])
                self.assertEqual(request.headers["x-api-key"], key)
            elif provider == "gemini":
                self.assertIn("gemini-test:streamGenerateContent", request.url.path)
                self.assertNotIn("UNTRUSTED_CANDIDATE_MARKER", json.dumps(payload["systemInstruction"]))
                self.assertIn("UNTRUSTED_CANDIDATE_MARKER", json.dumps(payload["contents"]))
                self.assertEqual(request.headers["x-goog-api-key"], key)
            else:
                self.assertEqual(str(request.url), "https://openrouter.ai/api/v1/chat/completions")
                self.assertEqual(payload["model"], "vendor/model-test:free")
                self.assertNotIn("UNTRUSTED_CANDIDATE_MARKER", payload["messages"][0]["content"])
                self.assertIn("UNTRUSTED_CANDIDATE_MARKER", payload["messages"][1]["content"])
                self.assertEqual(payload["provider"], {"require_parameters": True, "allow_fallbacks": False})
                self.assertNotIn("tools", payload)
                self.assertNotIn("models", payload)
                self.assertTrue(payload["stream"])
                self.assertEqual(request.headers["authorization"], f"Bearer {key}")
            stored = (self.ai.job_directory / f"{result['id']}.json").read_text()
            self.assertNotIn(key, stored)
            self.assertNotIn("UNTRUSTED_CANDIDATE_MARKER", stored)
            self.assertEqual(json.loads(stored)["output_limit"], {"max_chars": 12_000, "json_encoded": True})
            self.assertNotIn("kind", json.loads(stored))
            self.gpt.submit_response.assert_not_called()

    async def test_external_provider_stream_replays_snapshot_and_delivers_live_deltas(self):
        await self.ai.connect("anthropic", KEY_A)
        started, release = asyncio.Event(), asyncio.Event()
        async def handler(request):
            if request.method == "GET":
                return httpx.Response(200, json=models("anthropic"))
            started.set()
            await release.wait()
            return stream_answer("anthropic", "새 질문입니다.")
        self.ai._client._transport = httpx.MockTransport(handler)
        request = generation_request(selected())
        pending = await self.ai.submit_response(request)
        await started.wait()
        stream = self.ai.stream_response(pending["id"], request.output_limit)
        self.assertEqual(await anext(stream), {"type": "snapshot", "text": ""})
        next_event = asyncio.create_task(anext(stream))
        release.set()
        self.assertEqual(await next_event, {"type": "delta", "text": "새 질문입니다."})
        terminal = await anext(stream)
        self.assertEqual(terminal["type"], "result")
        self.assertEqual(terminal["result"]["status"], "completed")
        self.assertEqual(terminal["result"]["text"], "새 질문입니다.")
        await stream.aclose()

    async def test_failed_replacement_key_preserves_existing_connection_and_hides_provider_body(self):
        await self.ai.connect("anthropic", KEY_A)
        self.ai._client._transport = httpx.MockTransport(lambda _: httpx.Response(401, json={"error": {"message": "LEAKED_KEY"}}))
        with self.assertRaises(ProviderError) as caught:
            await self.ai.connect("anthropic", "new-invalid-private-key")
        self.assertNotIn("LEAKED_KEY", str(caught.exception))
        self.assertEqual(json.loads((self.ai.directory / "anthropic.json").read_text())["apiKey"], KEY_A)
        self.assertEqual((await self.ai.catalog())[1]["models"][0]["id"], "claude-test")

    async def test_native_http_errors_are_terminal_and_never_fallback_or_auto_retry(self):
        for code, expected in ((401, "PROVIDER_AUTH_REQUIRED"), (429, "PROVIDER_LIMIT_REACHED"), (500, "PROVIDER_REQUEST_FAILED")):
            await self.ai.connect("anthropic", KEY_A)
            posts = []
            def handler(request):
                posts.append(request)
                return httpx.Response(code, json={"error": {"message": KEY_A}})
            self.ai._client._transport = httpx.MockTransport(handler)
            result = await self.complete(selected())
            self.assertEqual(result["status"], "failed")
            self.assertTrue(result["error"].startswith(expected))
            self.assertNotIn(KEY_A, result["error"])
            self.assertEqual(len(posts), 1)
        self.gpt.submit_response.assert_not_called()

    async def test_disconnect_cancels_only_its_requests_and_late_completion_does_not_resurrect(self):
        await self.ai.connect("anthropic", KEY_A)
        await self.ai.connect("gemini", KEY_G)
        started, release = asyncio.Event(), asyncio.Event()
        async def handler(request):
            started.set()
            try:
                await release.wait()
            except asyncio.CancelledError:
                return stream_answer("anthropic")
            return stream_answer("anthropic")
        self.ai._client._transport = httpx.MockTransport(handler)
        pending = await self.ai.submit_response(generation_request(selected()))
        await started.wait()
        await self.ai.disconnect("anthropic")
        release.set()
        self.assertEqual((await self.ai.retrieve_response(pending["id"], INTERVIEW_POLICY))["status"], "cancelled")
        self.assertFalse((self.ai.directory / "anthropic.json").exists())
        self.assertTrue((self.ai.directory / "gemini.json").exists())
        await self.ai.delete_response(pending["id"])
        with self.assertRaises(ProviderError):
            await self.ai.retrieve_response(pending["id"], INTERVIEW_POLICY)
        self.assertFalse((self.ai.job_directory / f"{pending['id']}.json").exists())

    async def test_concurrent_job_limit_and_delete_cancel_pending_jobs(self):
        await self.ai.connect("anthropic", KEY_A)
        block = asyncio.Event()
        async def handler(_):
            await block.wait()
            return stream_answer("anthropic")
        self.ai._client._transport = httpx.MockTransport(handler)
        pending = [await self.ai.submit_response(generation_request(selected())) for _ in range(3)]
        with self.assertRaises(ProviderError) as caught:
            await self.ai.submit_response(generation_request(selected()))
        self.assertEqual(caught.exception.code, "PROVIDER_BUSY")
        await self.ai.delete_response(pending[0]["id"])
        replacement = await self.ai.submit_response(generation_request(selected()))
        self.assertNotEqual(replacement["id"], pending[0]["id"])

    async def test_restart_preserves_completed_results_and_marks_uncertain_jobs_failed(self):
        await self.ai.connect("anthropic", KEY_A)
        complete = await self.complete(selected())
        identifier = "resp_external_" + "1" * 32
        pending = {"provider": "anthropic", "kind": "interview", "result": {
            "id": identifier, "status": "queued", "text": "", "completedAt": None,
            "usage": {"inputTokens": 0, "outputTokens": 0}}}
        path = self.ai.job_directory / f"{identifier}.json"
        path.write_text(json.dumps(pending))
        os.chmod(path, 0o600)
        reopened = MultiProvider(chatgpt(), self.ai.directory, transport=httpx.MockTransport(lambda _: self.fail("No automatic inference after restart")))
        self.addAsyncCleanup(reopened.aclose)
        self.assertEqual(await reopened.retrieve_response(complete["id"], INTERVIEW_POLICY), complete)
        failed = await reopened.retrieve_response(identifier, INTERVIEW_POLICY)
        self.assertEqual(failed["status"], "failed")
        self.assertIn("PROVIDER_RESTARTED", failed["error"])
        migrated = json.loads(path.read_text())
        self.assertIsNone(migrated["output_limit"])
        self.assertNotIn("kind", migrated)

    async def test_legacy_completed_result_is_rechecked_with_caller_policy_without_job_kind(self):
        await self.ai.connect("anthropic", KEY_A)
        completed = await self.complete(selected())
        file = self.ai.job_directory / f"{completed['id']}.json"
        old = json.loads(file.read_text())
        old.pop("output_limit")
        old["kind"] = "opaque_legacy_feature"
        file.write_text(json.dumps(old))
        reopened = MultiProvider(chatgpt(), self.ai.directory, transport=httpx.MockTransport(lambda _: self.fail("No inference during migration")))
        self.addAsyncCleanup(reopened.aclose)
        self.assertEqual(await reopened.retrieve_response(completed["id"], INTERVIEW_POLICY), completed)
        oversized = await reopened.retrieve_response(completed["id"], OutputPolicy(2))
        self.assertEqual(oversized["status"], "failed")
        self.assertEqual(oversized["usage"], completed["usage"])
        self.assertTrue(oversized["error"].startswith("OUTPUT_TOO_LARGE"))
        self.assertNotIn("kind", json.loads(file.read_text()))

    async def test_model_pages_filter_specialized_unsupported_and_duplicate_models(self):
        pages = []
        def handler(request):
            pages.append(request)
            if "after_id" in request.url.params:
                return httpx.Response(200, json={"data": [{"id": "claude-second", "display_name": "Second"}], "has_more": False})
            return httpx.Response(200, json={"data": [*models()["data"],
                {"id": "claude-unsupported", "capabilities": {"structured_outputs": {"supported": False}}},
                {"id": "claude-retired", "lifecycle": "retired"}, {"id": "../malicious"}], "has_more": True, "last_id": "claude-test"})
        self.ai._client._transport = httpx.MockTransport(handler)
        connected = await self.ai.connect("anthropic", KEY_A)
        self.assertEqual([item["id"] for item in connected["models"]], ["claude-test", "claude-second"])
        self.assertEqual(len(pages), 2)
        self.ai._client._transport = httpx.MockTransport(lambda _: httpx.Response(200, json={"models": [*models("gemini")["models"],
            {"name": "models/gemini-image", "supportedGenerationMethods": ["generateContent"]},
            {"name": "models/gemini-embedding", "supportedGenerationMethods": ["embedContent"]}]}))
        connected = await self.ai.connect("gemini", KEY_G)
        self.assertEqual([item["id"] for item in connected["models"]], ["gemini-test"])

    async def test_unknown_models_invalid_ids_and_wrong_result_kind_fail(self):
        await self.ai.connect("anthropic", KEY_A)
        for selection in ({"provider": "anthropic", "id": "missing"}, {"provider": "anthropic", "id": "../secret"},
                          {"provider": "unknown", "id": "claude-test"}):
            with self.assertRaises(ProviderError):
                await self.ai.ensure_model(selection)
        result = await self.complete(selected())
        with self.assertRaises(ProviderError):
            await self.ai.retrieve_response(result["id"], REPORT_POLICY)
        with self.assertRaises(ProviderError):
            await self.ai.delete_response("resp_external_../credentials")

    async def test_chatgpt_lifecycle_is_unchanged_and_never_uses_external_keys(self):
        request = generation_request(session())
        await self.ai.submit_response(request)
        self.gpt.submit_response.assert_awaited_once_with(request)
        await self.ai.retrieve_response("resp_local_gpt", INTERVIEW_POLICY)
        await self.ai.cancel_response("resp_local_gpt")
        await self.ai.delete_response("resp_local_gpt")
        self.assertEqual(self.calls, [])

    async def test_openrouter_authentication_precedes_catalog_and_invalid_replacement_keeps_saved_key(self):
        await self.ai.connect("openrouter", KEY_R)
        self.assertEqual([request.url.path for request in self.calls], ["/api/v1/key", "/api/v1/models/user"])
        calls = []
        def handler(request):
            calls.append(request)
            return httpx.Response(401, json={"error": {"message": "SECRET_ERROR_BODY"}})
        self.ai._client._transport = httpx.MockTransport(handler)
        with self.assertRaises(ProviderError) as caught:
            await self.ai.connect("openrouter", "test-invalid-replacement-key")
        self.assertEqual(caught.exception.code, "PROVIDER_AUTH_REQUIRED")
        self.assertNotIn("SECRET_ERROR_BODY", str(caught.exception))
        self.assertEqual([request.url.path for request in calls], ["/api/v1/key"])
        self.assertEqual(json.loads((self.ai.directory / "openrouter.json").read_text())["apiKey"], KEY_R)
        self.assertEqual((await self.ai.ensure_model(selected("openrouter")["model"]))["id"], "vendor/model-test:free")
        self.ai._cache.clear()
        with self.assertRaises(ProviderError):
            await self.ai.ensure_model(selected("openrouter")["model"])

    async def test_openrouter_filters_routers_nontext_and_models_without_strict_schema_support(self):
        base = models("openrouter")["data"][0]
        entries = [base, copy.deepcopy(base)]
        for patch in ({"id": "vendor/../secret"}, {"id": "https://evil.invalid/model"}, {"id": "vendor//empty"},
                      {"id": "vendor/" + "x" * 160}, {"id": "openrouter/auto"},
                      {"id": "vendor/plain", "supported_parameters": ["response_format"]},
                      {"id": "vendor/image", "architecture": {"input_modalities": ["text"], "output_modalities": ["image"]}},
                      {"id": "vendor/embedding", "endpoints": ["/api/v1/embeddings"]}):
            entries.append({**copy.deepcopy(base), **patch})
        def handler(request):
            return httpx.Response(200, json={"data": {}} if request.url.path == "/api/v1/key" else {"data": entries})
        self.ai._client._transport = httpx.MockTransport(handler)
        status = await self.ai.connect("openrouter", KEY_R)
        self.assertEqual(status["models"], [{"id": base["id"], "name": base["name"]}])
        for invalid in ("vendor/../secret", "https://evil.invalid/model", "vendor//empty", "vendor/" + "x" * 160):
            with self.assertRaises(ProviderError) as caught:
                await self.ai.ensure_model({"provider": "openrouter", "id": invalid})
            self.assertEqual(caught.exception.code, "MODEL_INVALID")

    async def test_openrouter_catalog_is_bounded_and_never_saves_unverified_credentials(self):
        for payload, expected in (({"data": [models("openrouter")["data"][0]] * 2001}, "PROVIDER_RESPONSE_LIMIT"),
                                  ({"data": "invalid"}, "PROVIDER_RESPONSE_INVALID")):
            def handler(request):
                return httpx.Response(200, json={"data": {}} if request.url.path == "/api/v1/key" else payload)
            self.ai._client._transport = httpx.MockTransport(handler)
            with self.assertRaises(ProviderError) as caught:
                await self.ai.connect("openrouter", KEY_R)
            self.assertEqual(caught.exception.code, expected)
            self.assertFalse((self.ai.directory / "openrouter.json").exists())

    async def test_credentials_survive_restart_and_symlink_storage_is_rejected(self):
        await self.ai.connect("gemini", KEY_G)
        reopened = MultiProvider(chatgpt(), self.ai.directory, transport=httpx.MockTransport(lambda _: httpx.Response(200, json=models("gemini"))))
        self.addAsyncCleanup(reopened.aclose)
        self.assertTrue((await reopened.catalog())[2]["connected"])
        link = Path(self.temp.name) / "linked"
        link.symlink_to(self.ai.directory, target_is_directory=True)
        with self.assertRaises(ValueError):
            MultiProvider(chatgpt(), link)


class ModelServiceTests(unittest.IsolatedAsyncioTestCase):
    def provider(self):
        return SimpleNamespace(catalog=AsyncMock(return_value=[
            {"id": "chatgpt", "connected": True, "models": [{"id": "gpt-6-astra"}]},
            {"id": "openrouter", "connected": True, "models": [{"id": "vendor/model"}]}]),
            connect=AsyncMock(), disconnect=AsyncMock(), ensure_model=AsyncMock(side_effect=lambda selection: selection))

    async def test_account_selection_and_personal_plan_are_enforced_without_http(self):
        provider = self.provider()
        service = ModelService(provider)
        user = {"role": "user", "preferredModel": {"provider": "chatgpt", "id": "gpt-6-astra"}}
        catalog = await service.catalog(user)
        self.assertEqual([entry["id"] for entry in catalog["providers"]], ["openrouter"])
        self.assertEqual(catalog["defaultModel"], {"provider": "openrouter", "id": "vendor/model"})
        with self.assertRaises(DomainError) as caught:
            await service.select(user, {"provider": "chatgpt", "id": "gpt-6-astra"})
        self.assertEqual(caught.exception.status, 403)
        provider.ensure_model.assert_not_awaited()
        self.assertEqual(await service.select(user, {"provider": "openrouter", "id": "vendor/model", "name": "Stored display label"}),
                         {"provider": "openrouter", "id": "vendor/model"})

    async def test_connection_admin_location_and_input_policy_live_in_service(self):
        provider = self.provider()
        service = ModelService(provider)
        for user, local in (({"role": "user"}, True), ({"role": "admin"}, False)):
            with self.assertRaises(DomainError) as caught:
                await service.connect(user, "openrouter", {"apiKey": KEY_R}, server_browser=local)
            self.assertEqual(caught.exception.status, 403)
            with self.assertRaises(DomainError):
                await service.disconnect(user, "openrouter", server_browser=local)
        admin = {"role": "admin"}
        for provider_id, data in (("chatgpt", {"apiKey": KEY_R}), ("openrouter", {"apiKey": KEY_R, "url": "https://bad.invalid"}),
                                  ("openrouter", {"apiKey": "short"})):
            with self.assertRaises(DomainError):
                await service.connect(admin, provider_id, data, server_browser=True)
        provider.connect.assert_not_awaited()
        provider.disconnect.assert_not_awaited()
        await service.connect(admin, "openrouter", {"apiKey": KEY_R}, server_browser=True)
        provider.connect.assert_awaited_once_with("openrouter", KEY_R)
        await service.disconnect(admin, "openrouter", server_browser=True)
        provider.disconnect.assert_awaited_once_with("openrouter")


class NativeTranslationTests(unittest.TestCase):
    def test_evaluation_and_compaction_schemas_are_translated_without_unsupported_anthropic_bounds(self):
        state = selected()
        state.update(status="EVALUATING", frozenRevision=0)
        state["job"]["kind"] = "evaluation"
        request = build_response_request(state)
        original = copy.deepcopy(request)
        _, body = _native_request("anthropic", request)
        self.assertEqual(body["output_config"]["format"]["type"], "json_schema")
        schema = body["output_config"]["format"]["schema"]
        self.assertNotIn('"maxLength":', json.dumps(schema))
        self.assertNotIn('"maximum":', json.dumps(schema))
        self.assertIn("Constraints:", json.dumps(schema))
        self.assertEqual(request, original)
        _, gemini = _native_request("gemini", request)
        self.assertEqual(gemini["generationConfig"]["responseJsonSchema"], original["text"]["format"]["schema"])
        _, router = _native_request("openrouter", request)
        self.assertEqual(router["response_format"]["type"], "json_schema")
        self.assertEqual(router["response_format"]["json_schema"]["schema"], schema)
        self.assertTrue(router["response_format"]["json_schema"]["strict"])
        self.assertEqual(router["max_tokens"], original["max_output_tokens"])
        large = long_session()
        large["job"]["contextPlan"] = plan_compaction(large)
        _, compact = _native_request("anthropic", build_response_request(large))
        self.assertEqual(set(compact["output_config"]["format"]["schema"]["properties"]), {"message", "summary"})
        _, router_compact = _native_request("openrouter", build_response_request(large))
        self.assertEqual(set(router_compact["response_format"]["json_schema"]["schema"]["properties"]), {"message", "summary"})

    def test_refusal_truncated_and_oversized_responses_are_not_accepted_as_complete_answers(self):
        for provider, reason, expected in (("anthropic", "refusal", "MODEL_REFUSAL"), ("gemini", "SAFETY", "MODEL_REFUSAL"),
                                           ("anthropic", "max_tokens", "INCOMPLETE_RESPONSE"), ("gemini", "MAX_TOKENS", "INCOMPLETE_RESPONSE"),
                                           ("openrouter", "content_filter", "MODEL_REFUSAL"), ("openrouter", "length", "INCOMPLETE_RESPONSE"),
                                           ("openrouter", "tool_calls", "INCOMPLETE_RESPONSE")):
            result = _native_result(provider, "resp_test", answer(provider, reason=reason), INTERVIEW_POLICY)
            self.assertNotEqual(result["status"], "completed")
            self.assertTrue(result["error"].startswith(expected))
        result = _native_result("anthropic", "resp_test", answer(text="가" * 12_001), INTERVIEW_POLICY)
        self.assertEqual(result["text"], "")
        self.assertTrue(result["error"].startswith("OUTPUT_TOO_LARGE"))

    def test_openrouter_explicit_refusal_invalid_responses_and_embedded_errors_are_safe(self):
        raw = answer("openrouter")
        raw["choices"][0]["message"]["refusal"] = "refused"
        result = _native_result("openrouter", "resp_test", raw, INTERVIEW_POLICY)
        self.assertTrue(result["error"].startswith("MODEL_REFUSAL"))
        for raw in ({"choices": []}, {"choices": [{"message": None}]}, {"error": {"code": 402, "message": KEY_R}}):
            with self.assertRaises(ProviderError) as caught:
                _native_result("openrouter", "resp_test", raw, INTERVIEW_POLICY)
            self.assertNotIn(KEY_R, str(caught.exception))


if __name__ == "__main__":
    unittest.main()
