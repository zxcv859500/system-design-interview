from copy import deepcopy
import json
import time
import unittest
from uuid import uuid4

from backend.tests.factories import create_session
from backend.modules.interviews.domain import empty_workspace, mutate_session
from backend.modules.interviews.domain.lifecycle import consume, fail
from backend.tests.test_domain import reporting_fixture


def completed(text="다음으로 데이터 모델을 설명해 주세요."):
    return {"id": "resp_test", "status": "completed", "text": text, "completedAt": 2000, "usage": {"inputTokens": 10, "outputTokens": 20}}


def mutate(session, action, now=1500, **fields):
    return mutate_session(session, {"action": action, "requestId": str(uuid4()), "version": session["version"], **fields}, now)


class LifecycleTests(unittest.TestCase):
    def test_finishing_accepted_answer_waits_then_evaluates_frozen_design(self):
        session = create_session("id", "owner", "simple-url-shortener", 1000)
        session = mutate(session, "answer", text="302 응답을 사용합니다.")
        revision = session["job"]["revision"]
        session = mutate(session, "finish", 1600, document={**empty_workspace(), "notes": "만료된 링크는 410 응답"})
        frozen = session["frozenRevision"]
        self.assertEqual(session["status"], "FINISHING")
        consume(session, completed(), 2200)
        self.assertEqual((session["status"], session["job"]["kind"], session["job"]["revision"]), ("EVALUATING", "evaluation", frozen))
        self.assertEqual(session["turns"][-1]["revision"], revision)
        self.assertEqual(sum(turn["role"] == "user" for turn in session["turns"]), 1)
        self.assertEqual(session["job"]["createdAt"], 2200)

    def test_late_polling_resumes_at_completion_and_clamps_future_times(self):
        for completed_at, expected in [(2000, 2000), (9000, 5000), (None, 5000)]:
            session = mutate(create_session("id", "owner", "simple-url-shortener", 1000), "answer", text="요구사항을 확인하겠습니다.")
            consume(session, {**completed(), "completedAt": completed_at}, 5000)
            self.assertEqual(session["activeSince"], expected)
            self.assertEqual(session["elapsedMs"], 500)

    def test_missing_completion_time_uses_current_time_when_not_supplied(self):
        session = mutate(create_session("id", "owner", "simple-url-shortener", 1000), "answer", text="조건을 확인하겠습니다.")
        before = time.time_ns() // 1_000_000
        consume(session, {**completed(), "completedAt": None})
        self.assertGreaterEqual(session["activeSince"], before)
        self.assertEqual(session["elapsedMs"], 500)

    def test_failed_evaluation_preserves_snapshot_and_retries(self):
        session = mutate(create_session("id", "owner", "payment-system", 1000), "finish")
        consume(session, completed('{"score":100}'), 1600)
        self.assertEqual(session["status"], "EVALUATION_FAILED")
        self.assertIsNone(session["report"])
        self.assertEqual(session["frozenRevision"], 0)
        before = deepcopy(session["revisions"])
        session = mutate(session, "retry", 1700)
        self.assertEqual(session["status"], "EVALUATING")
        self.assertEqual(session["revisions"], before)

    def test_interview_failure_during_finish_preserves_candidate_evidence(self):
        session = mutate(create_session("id", "owner", "inventory-system", 1000), "answer", 1100, text="예약 TTL은 10분입니다.")
        session = mutate(session, "finish", 1200)
        fail(session, "network", 1300)
        self.assertEqual(session["status"], "EVALUATING")
        self.assertEqual(sum(turn["role"] == "user" for turn in session["turns"]), 1)
        self.assertEqual(session["job"]["createdAt"], 1300)

    def test_pending_terminal_and_empty_events_keep_usage_and_job_contract(self):
        session = mutate(create_session("id", "owner", "inventory-system", 1000), "answer", 1100, text="예약 TTL은 10분입니다.")
        consume(session, {**completed("일부 응답"), "status": "in_progress"}, 1200)
        self.assertEqual((session["job"]["status"], session["job"]["partial"], session["job"]["responseId"]), ("running", "일부 응답", "resp_test"))
        self.assertEqual(session["usage"]["inputTokens"], 0)
        consume(session, {**completed(), "status": "incomplete", "error": "safe error"}, 1400)
        self.assertEqual((session["job"]["status"], session["job"]["error"], session["activeSince"]), ("failed", "safe error", 1400))
        self.assertEqual(session["usage"]["inputTokens"], 10)
        retry = mutate(session, "retry", 1500)
        consume(retry, completed("\ufeff \u00a0"), 1700)
        self.assertEqual(retry["job"]["status"], "failed")
        self.assertEqual(len(retry["turns"]), 2)

    def test_valid_evaluation_completes_and_no_job_is_a_noop(self):
        session, raw = reporting_fixture()
        consume(session, completed(json.dumps(raw, ensure_ascii=False)), 6000)
        self.assertEqual(session["status"], "COMPLETED")
        self.assertEqual(session["report"]["overall"], 80)
        self.assertIsNone(session["job"])
        before = deepcopy(session)
        consume(session, completed(), 7000)
        fail(session, "ignored", 8000)
        self.assertEqual(session, before)


if __name__ == "__main__":
    unittest.main()
