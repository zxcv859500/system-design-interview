import copy
import unittest
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch
from uuid import uuid4

from backend.core.errors import ProviderError
from backend.tests.factories import create_session
from backend.modules.interviews.domain import DomainError, empty_workspace, mutate_session
from backend.modules.interviews.jobs import view
from backend.tests.factories import make_job_service as JobService


def session():
    state = create_session("s1", "private-owner", "simple-url-shortener", 1000)
    return mutate_session(state, {"action": "answer", "requestId": str(uuid4()), "version": state["version"], "text": "302 응답을 사용합니다."}, 1100)


def result(status="completed", text="캐시 만료는 어떻게 처리하시겠어요?"):
    return {"id": "resp_local_test", "status": status, "text": text, "completedAt": 2000,
            "usage": {"inputTokens": 10, "outputTokens": 20}}


class MemoryStore:
    def __init__(self, state):
        self.state = copy.deepcopy(state)
        self.conflicts = 0
        self.cas_calls = 0
        self.writes = []

    def find_session(self, session_id, owner):
        return copy.deepcopy(self.state) if self.state and (self.state["id"], self.state["owner"]) == (session_id, owner) else None

    def compare_and_swap(self, previous, updated):
        self.cas_calls += 1
        if self.conflicts:
            self.conflicts -= 1
            return False
        if self.state is None or (self.state["id"], self.state["owner"], self.state["version"]) != (previous["id"], previous["owner"], previous["version"]):
            return False
        self.writes.append(copy.deepcopy(updated))
        self.state = copy.deepcopy(updated)
        return True


def provider(response=None):
    return SimpleNamespace(submit_response=AsyncMock(return_value=response or result()),
                           retrieve_response=AsyncMock(return_value=response or result()),
                           cancel_response=AsyncMock(), delete_response=AsyncMock())


class JobsTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.clock = patch("backend.modules.interviews.jobs.now_ms", return_value=5000)
        self.clock.start()
        self.addCleanup(self.clock.stop)

    async def test_no_job_or_failed_job_never_calls_provider(self):
        state = session()
        transport = provider()
        for job in (None, {**state["job"], "status": "failed"}):
            candidate = {**state, "job": job}
            self.assertEqual(await JobService(MemoryStore(candidate), transport).advance_job(candidate), candidate)
        transport.submit_response.assert_not_called()
        transport.retrieve_response.assert_not_called()

    async def test_submission_claims_once_then_persists_provider_status(self):
        state = session()
        store = MemoryStore(state)
        transport = provider(result("queued", ""))
        service = JobService(store, transport)
        updated = await service.advance_job(state)
        submitted = transport.submit_response.call_args.args[0]
        self.assertEqual(store.writes[0]["job"]["leaseUntil"], 35000)
        self.assertEqual(store.writes[0]["job"]["attempt"], 1)
        self.assertEqual(submitted.payload["model"], "gpt-6-astra")
        self.assertNotIn("owner", submitted.payload)
        self.assertEqual(updated["job"]["responseId"], "resp_local_test")
        self.assertEqual(updated["job"]["leaseUntil"], 0)
        self.assertEqual(updated["usage"]["calls"], 1)
        self.assertEqual(updated["version"], state["version"] + 2)
        self.assertEqual(state["usage"]["calls"], 0)
        store.conflicts = 1
        await service.advance_job(state)
        self.assertEqual(transport.submit_response.await_count, 1)

    async def test_live_lease_waits_and_expired_unknown_outcome_fails_without_resubmission(self):
        state = session()
        state["job"].update(status="running", leaseUntil=6000)
        store, transport = MemoryStore(state), provider()
        service = JobService(store, transport)
        self.assertEqual(await service.advance_job(state), state)
        state["job"]["leaseUntil"] = 4999
        store.state = copy.deepcopy(state)
        updated = await service.advance_job(state)
        self.assertEqual(updated["job"]["status"], "failed")
        self.assertIn("접수 결과", updated["job"]["error"])
        transport.submit_response.assert_not_called()

    async def test_late_completion_merges_latest_document_but_keeps_pinned_revision_and_time(self):
        state = session()
        pinned_revision, pinned_phase = state["job"]["revision"], state["job"]["phase"]
        store, transport = MemoryStore(state), provider()
        async def accepted(_submitted):
            current = store.state
            current["revisions"].append({"id": 1, "at": 3000, "document": {**empty_workspace(), "notes": "작성 중인 최신 설계"}})
            current["version"] += 1
            return result()
        transport.submit_response.side_effect = accepted
        updated = await JobService(store, transport).advance_job(state)
        self.assertEqual(updated["revisions"][-1]["document"]["notes"], "작성 중인 최신 설계")
        self.assertEqual(updated["turns"][-1]["revision"], pinned_revision)
        self.assertEqual(updated["turns"][-1]["phase"], pinned_phase)
        self.assertEqual(updated["activeSince"], 2000)
        self.assertEqual(updated["elapsedMs"], 100)
        self.assertEqual(updated["usage"], {"inputTokens": 10, "outputTokens": 20, "calls": 1})
        transport.cancel_response.assert_awaited_once_with("resp_local_test")
        transport.delete_response.assert_awaited_once_with("resp_local_test")

    async def test_pending_partial_updates_and_duplicate_completion_do_not_duplicate_turns_or_usage(self):
        state = session()
        state["job"].update(status="running", responseId="resp_local_test", partial="")
        store, transport = MemoryStore(state), provider(result("in_progress", "부분 답변"))
        service = JobService(store, transport)
        partial = await service.advance_job(state)
        self.assertEqual(partial["job"]["partial"], "부분 답변")
        self.assertEqual(partial["usage"]["inputTokens"], 0)
        self.assertEqual((await service.advance_job(partial))["version"], partial["version"])
        transport.retrieve_response.return_value = result()
        completed = await service.advance_job(partial)
        again = await service.advance_job(partial)
        self.assertEqual(again["turns"], completed["turns"])
        self.assertEqual(again["usage"], completed["usage"])

    async def test_finishing_inflight_answer_queues_evaluation_of_frozen_design(self):
        state = session()
        state["job"].update(status="running", responseId="resp_local_test")
        state = mutate_session(state, {"action": "finish", "requestId": str(uuid4()), "version": state["version"],
                                       "document": {**empty_workspace(), "notes": "만료된 링크는 410"}}, 1500)
        transport = provider()
        updated = await JobService(MemoryStore(state), transport).advance_job(state)
        self.assertEqual(updated["status"], "EVALUATING")
        self.assertEqual(updated["job"]["kind"], "evaluation")
        self.assertEqual(updated["job"]["revision"], state["frozenRevision"])
        self.assertEqual(updated["turns"][-1]["revision"], 0)
        transport.delete_response.assert_awaited_once()

    async def test_unknown_submit_error_is_terminal_and_raw_errors_are_not_exposed(self):
        for error in (ProviderError("PROVIDER_CONNECTION_FAILED", "접수 여부를 확인하지 못했습니다.", True), RuntimeError("PRIVATE_PROVIDER_SECRET")):
            state = session()
            store, transport = MemoryStore(state), provider()
            transport.submit_response.side_effect = error
            service = JobService(store, transport)
            failed = await service.advance_job(state)
            self.assertEqual(failed["job"]["status"], "failed")
            self.assertNotIn("PRIVATE", failed["job"]["error"])
            await service.advance_job(failed)
            transport.submit_response.assert_awaited_once()

    async def test_poll_failure_retries_read_only_until_deadline_then_cleans_up(self):
        state = session()
        state["job"].update(status="running", responseId="resp_local_test")
        store, transport = MemoryStore(state), provider()
        transport.retrieve_response.side_effect = RuntimeError("PRIVATE_PROVIDER_SECRET")
        service = JobService(store, transport)
        self.assertEqual(await service.advance_job(state), state)
        with patch("backend.modules.interviews.jobs.now_ms", return_value=700_000):
            failed = await service.advance_job(state)
        self.assertEqual(failed["job"]["status"], "failed")
        self.assertNotIn("PRIVATE", failed["job"]["error"])
        transport.cancel_response.assert_awaited_once()
        transport.delete_response.assert_awaited_once()

    async def test_pending_timeout_fails_but_late_completed_result_is_kept(self):
        for status in ("in_progress", "completed"):
            state = session()
            state["job"].update(status="running", responseId="resp_local_test")
            transport = provider(result(status))
            with patch("backend.modules.interviews.jobs.now_ms", return_value=700_000):
                updated = await JobService(MemoryStore(state), transport).advance_job(state)
            if status == "in_progress":
                self.assertEqual(updated["job"]["status"], "failed")
                self.assertIn("10분", updated["job"]["error"])
                transport.cancel_response.assert_awaited_once()
            else:
                self.assertIsNone(updated["job"])
                self.assertEqual(updated["activeSince"], 2000)

    async def test_deleted_session_cleans_up_submitted_and_polled_results(self):
        for polling in (False, True):
            state = session()
            if polling:
                state["job"].update(status="running", responseId="resp_local_test")
            store, transport = MemoryStore(state), provider()
            async def disappear(*_args):
                store.state = None
                return result()
            if polling:
                transport.retrieve_response.side_effect = disappear
            else:
                transport.submit_response.side_effect = disappear
            with self.assertRaises(DomainError) as caught:
                await JobService(store, transport).advance_job(state)
            self.assertEqual(caught.exception.status, 404)
            transport.cancel_response.assert_awaited_once()
            transport.delete_response.assert_awaited_once()

    async def test_deadline_cleanup_waits_for_persisted_failure_when_all_cas_attempts_conflict(self):
        state = session()
        state["job"].update(status="running", responseId="resp_local_test")
        store, transport = MemoryStore(state), provider(result("in_progress", ""))
        store.conflicts = 6
        with patch("backend.modules.interviews.jobs.now_ms", return_value=700_000):
            updated = await JobService(store, transport).advance_job(state)
        self.assertEqual(updated["job"]["status"], "running")
        self.assertEqual(store.cas_calls, 6)
        transport.cancel_response.assert_not_called()
        transport.delete_response.assert_not_called()

    async def test_failed_immediate_response_is_cleaned_and_cas_retries_do_not_duplicate_usage(self):
        state = session()
        store, transport = MemoryStore(state), provider({**result("failed"), "error": "SAFE_FAILURE"})
        async def accepted(_state):
            store.conflicts = 2
            return {**result("failed"), "error": "SAFE_FAILURE"}
        transport.submit_response.side_effect = accepted
        updated = await JobService(store, transport).advance_job(state)
        self.assertEqual(updated["usage"], {"inputTokens": 10, "outputTokens": 20, "calls": 1})
        self.assertEqual(store.cas_calls, 4)
        transport.cancel_response.assert_awaited_once()
        transport.delete_response.assert_awaited_once()

    def test_view_removes_owner_operations_and_provider_details_without_mutating_record(self):
        state = session()
        state["job"].update(responseId="resp_local_private", leaseUntil=9999)
        exposed = view(state)
        self.assertNotIn("owner", exposed)
        self.assertNotIn("operations", exposed)
        self.assertNotIn("responseId", exposed["job"])
        self.assertNotIn("leaseUntil", exposed["job"])
        self.assertEqual(exposed["serverNow"], 5000)
        exposed["revisions"][0]["document"]["notes"] = "client edit"
        self.assertEqual(state["revisions"][0]["document"]["notes"], "")
