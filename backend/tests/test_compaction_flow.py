"""Exercise compression through the real claim, provider, and completion paths."""
import copy
import json
import tempfile
import unittest
from unittest.mock import patch

import httpx

from backend.modules.models.adapters.chatgpt import Provider
from backend.tests.factories import build_response_request, generation_request
from backend.modules.interviews.requests import output_policy
from backend.modules.models.ports import OutputPolicy
from backend.modules.interviews.domain.context import context_records, plan_compaction
from backend.tests.factories import create_session
from backend.modules.interviews.domain import empty_workspace, queued_job
from backend.modules.interviews.jobs import view
from backend.tests.factories import make_job_service as JobService
from backend.modules.interviews.domain.lifecycle import consume
from backend.modules.interviews.repository import Store
from backend.tests.test_jobs import MemoryStore, provider, result
from backend.modules.interviews.domain.validation import js_stringify, utf16_len


def long_session():
    state = create_session("compression-test", "test-owner", "simple-url-shortener", 1000)
    state["turns"] = [{
        "id": f"turn-{i}", "role": "assistant" if i % 2 == 0 else "user",
        "text": f"발언 {i}: " + ("읽기 요청은 캐시를 사용하고 만료 시 원본을 조회합니다. " * 75),
        "at": 1000 + i, "revision": 0, "phase": 0,
    } for i in range(20)]
    state["job"] = queued_job("interview", 1500, 0, 0)
    state["activeSince"] = None
    return state


def summary():
    return {"requirements": "단축 URL의 조회를 논의했다.", "assumptions": "사용자는 읽기가 많다고 가정했다.",
            "decisions": "캐시를 사용하고 만료 시 원본을 조회한다.", "superseded": "",
            "openQuestions": "캐시 장애 대응은 아직 확인하지 않았다.", "discussion": "요구사항 단계의 논의."}


def envelope(memory=None, message="캐시 장애 시에는 어떻게 대응하시겠어요?"):
    return js_stringify({"message": message, "summary": summary() if memory is None else memory})


class CompactionFlowTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        clock = patch("backend.modules.interviews.jobs.now_ms", return_value=5000)
        clock.start()
        self.addCleanup(clock.stop)

    async def test_one_call_persists_memory_and_only_question_then_reuses_smaller_context(self):
        state = long_session()
        original_turns = copy.deepcopy(state["turns"])
        original_revisions = copy.deepcopy(state["revisions"])
        store, transport = MemoryStore(state), provider(result(text=envelope()))
        updated = await JobService(store, transport).advance_job(state)
        transport.submit_response.assert_awaited_once()
        submitted = transport.submit_response.call_args.args[0]
        self.assertIn("contextPlan", store.writes[0]["job"])
        request = submitted.payload
        self.assertEqual(request["text"]["format"]["name"], "interview_with_memory")
        self.assertEqual(updated["usage"]["calls"], 1)
        self.assertEqual(updated["turns"][:-1], original_turns)
        self.assertEqual(updated["revisions"], original_revisions)
        self.assertEqual(updated["turns"][-1]["text"], "캐시 장애 시에는 어떻게 대응하시겠어요?")
        self.assertEqual(updated["contextMemory"]["compactions"], 1)
        self.assertIsNone(updated["job"])
        self.assertLess(utf16_len(js_stringify(context_records(updated))),
                        utf16_len(js_stringify(context_records(updated, use_memory=False))))
        displayed = view(updated)
        self.assertNotIn("contextMemory", displayed)
        self.assertEqual(displayed["context"]["compactions"], 1)
        self.assertGreaterEqual(len(context_records(updated)["turns"]), 8)

    async def test_polling_hides_partial_envelope_and_duplicate_completion_is_idempotent(self):
        state = long_session()
        store, transport = MemoryStore(state), provider(result("queued", ""))
        service = JobService(store, transport)
        pending = await service.advance_job(state)
        transport.retrieve_response.return_value = result("in_progress", '{"summary":{"requirements":"PRIVATE_MEMORY')
        partial = await service.advance_job(pending)
        transport.retrieve_response.assert_awaited_with("resp_local_test", output_policy(pending))
        self.assertEqual(partial["job"]["partial"], "")
        shown = view(partial)
        self.assertTrue(shown["job"]["compacting"])
        self.assertNotIn("contextPlan", shown["job"])
        self.assertNotIn("PRIVATE_MEMORY", js_stringify(shown))
        transport.retrieve_response.return_value = result(text=envelope())
        completed = await service.advance_job(partial)
        duplicate = await service.advance_job(partial)
        self.assertEqual(duplicate["turns"], completed["turns"])
        self.assertEqual(duplicate["usage"], completed["usage"])
        self.assertEqual(duplicate["contextMemory"], completed["contextMemory"])

    async def test_late_memory_merges_newer_draft_without_changing_job_revision(self):
        state = long_session()
        store, transport = MemoryStore(state), provider()
        async def accepted(_):
            store.state["revisions"].append({"id": 1, "at": 3000,
                "document": {**empty_workspace(), "notes": "작성 중인 새 설계"}})
            store.state["version"] += 1
            return result(text=envelope())
        transport.submit_response.side_effect = accepted
        updated = await JobService(store, transport).advance_job(state)
        self.assertIn("contextMemory", updated)
        self.assertEqual(updated["revisions"][-1]["document"]["notes"], "작성 중인 새 설계")
        self.assertEqual(updated["turns"][-1]["revision"], 0)

    async def test_sqlite_restart_reuses_memory_without_changing_original_records(self):
        state = long_session()
        with tempfile.TemporaryDirectory() as directory:
            path = directory + "/interviews.sqlite3"
            store = Store(path)
            self.assertTrue(store.insert_session(state))
            updated = await JobService(store, provider(result(text=envelope()))).advance_job(state)
            reopened = Store(path).find_session(state["id"], state["owner"])
            self.assertEqual(reopened, updated)
            self.assertIn("memory", context_records(reopened))
            self.assertEqual(reopened["turns"][:-1], state["turns"])
            self.assertEqual(reopened["revisions"], state["revisions"])

    async def test_finish_during_compaction_keeps_full_original_evaluation_evidence(self):
        state = long_session()
        state["status"] = "FINISHING"
        state["frozenRevision"] = 0
        store, transport = MemoryStore(state), provider(result(text=envelope()))
        updated = await JobService(store, transport).advance_job(state)
        self.assertEqual(updated["status"], "EVALUATING")
        self.assertEqual(updated["job"]["kind"], "evaluation")
        data = json.loads(build_response_request(updated)["input"][0]["content"][0]["text"])
        self.assertEqual(len(data["turns"]), len(state["turns"]) + 1)
        self.assertEqual(data["turns"][0]["text"], state["turns"][0]["text"])
        self.assertNotIn("memory", data)
        self.assertIsNone(plan_compaction(updated))

    async def test_invalid_summary_keeps_valid_question_and_original_context(self):
        state = long_session()
        store, transport = MemoryStore(state), provider(result(text=envelope({"decisions": "invalid"})))
        updated = await JobService(store, transport).advance_job(state)
        self.assertIsNone(updated["job"])
        self.assertNotIn("contextMemory", updated)
        self.assertEqual(updated["turns"][-1]["text"], "캐시 장애 시에는 어떻게 대응하시겠어요?")
        self.assertEqual(len(context_records(updated)["turns"]), len(updated["turns"]))

    async def test_malformed_envelope_fails_without_leaking_json_or_repeating_usage(self):
        state = long_session()
        store, transport = MemoryStore(state), provider(result("queued", ""))
        service = JobService(store, transport)
        pending = await service.advance_job(state)
        transport.retrieve_response.return_value = result(text='{"summary":"PRIVATE_BROKEN')
        failed = await service.advance_job(pending)
        self.assertEqual(failed["job"]["status"], "failed")
        self.assertEqual(failed["turns"], state["turns"])
        self.assertNotIn("PRIVATE_BROKEN", js_stringify(view(failed)))
        again = await service.advance_job(pending)
        self.assertEqual(again["usage"], failed["usage"])
        self.assertNotIn("contextMemory", again)

    async def test_provider_accepts_compaction_output_above_plain_interview_limit(self):
        state = long_session()
        state["job"]["contextPlan"] = plan_compaction(state)
        output = js_stringify({"message": "질문" * 5000, "summary": {key: "요약" * 400 for key in summary()}})
        self.assertGreater(utf16_len(output), 12_000)
        raw = {"id": "resp_context", "status": "completed", "output": [
            {"type": "message", "role": "assistant", "content": [{"type": "output_text", "text": output}]}]}
        transport = httpx.MockTransport(lambda _: httpx.Response(200, json=raw))
        ai = Provider("http://127.0.0.1:5173/__local-ai/v1", "test-internal-secret", transport=transport)
        self.addAsyncCleanup(ai.aclose)
        self.assertEqual((await ai.submit_response(generation_request(state)))["status"], "completed")
        self.assertEqual((await ai.retrieve_response("resp_context", output_policy(state)))["status"], "completed")
        self.assertEqual((await ai.retrieve_response("resp_context", OutputPolicy(12_000, json_encoded=True)))["status"], "failed")

    def test_oversized_question_is_rejected_even_with_valid_memory_envelope(self):
        state = long_session()
        state["job"]["contextPlan"] = plan_compaction(state)
        consume(state, result(text=envelope(message="가" * 12_001)), 2000)
        self.assertEqual(state["job"]["status"], "failed")
        self.assertNotIn("contextMemory", state)


if __name__ == "__main__":
    unittest.main()
