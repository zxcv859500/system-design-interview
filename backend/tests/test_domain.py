from copy import deepcopy
import json
import unittest
from uuid import uuid4

from backend.tests.factories import create_session
from backend.modules.interviews.domain import CRITERIA, MAX_DURATION_MS, DomainError, elapsed_at, empty_workspace, mutate_session
from backend.tests.factories import get_private_problem, list_public_problems
from backend.modules.interviews.domain.report import validate_report
from backend.modules.interviews.domain.validation import js_stringify, utf16_len, validate_create, validate_mutation, validate_workspace

START = 1_000


def fresh(problem="simple-url-shortener"):
    return create_session(str(uuid4()), "test-owner", problem, START)


def operation(session, action, **fields):
    return {"requestId": str(uuid4()), "version": session["version"], "action": action, **fields}


def reporting_fixture():
    session = fresh()
    document = {**empty_workspace(), "notes": "조회 캐시 TTL은 만료 시각보다 짧습니다.", "nodes": [{"id": "cache", "position": {"x": 0, "y": 0}, "data": {"label": "Redis", "description": "원본 URL과 만료 시각을 저장합니다."}}]}
    answered = mutate_session(session, operation(session, "answer", text="URL 매핑을 데이터베이스에 저장하고 만료 시각을 확인합니다.", document=document), START + 1_000)
    answered.update(job=None, activeSince=START + 2_000)
    finished = mutate_session(answered, operation(answered, "finish"), START + 3_000)
    user = next(turn for turn in finished["turns"] if turn["role"] == "user")
    raw = {"summary": "설계 기록에 근거한 평가입니다.", "criteria": [{"criterion": criterion, "score": 4, "status": "observed", "reason": "근거를 확인했습니다.", "evidence": [{"turnId": user["id"], "revision": user["revision"], "elementId": None, "quote": "만료 시각을 확인합니다."}]} for criterion in CRITERIA], "strengths": ["명시적인 만료 검사"], "improvements": ["캐시 장애 흐름을 추가하세요."]}
    return finished, raw


class DomainTests(unittest.TestCase):
    def rejects(self, status, function, *args):
        with self.assertRaises(DomainError) as caught:
            function(*args)
        self.assertEqual(caught.exception.status, status)

    def test_versioned_seeds_and_isolated_documents(self):
        self.assertTrue({"payment-system", "inventory-system", "simple-url-shortener"} <= {item["id"] for item in list_public_problems()})
        for problem in list_public_problems():
            session = fresh(problem["id"])
            self.assertEqual(session["problemVersion"], "1.0.0")
            self.assertEqual(session["promptVersion"], "interview-ko-v4")
            self.assertEqual(session["version"], 0)
            self.assertEqual(session["turns"][0]["role"], "assistant")
            self.assertEqual(get_private_problem(problem["id"])["problem_version"], session["problemVersion"])
        self.rejects(404, fresh, "missing")
        fresh()["revisions"][0]["document"]["notes"] = "changed"
        self.assertEqual(fresh()["revisions"][0]["document"]["notes"], "")

    def test_answer_pins_job_and_revision_without_mutating_inputs(self):
        session = fresh()
        document = {**empty_workspace(), "notes": "읽기가 쓰기보다 100배 많습니다."}
        result = mutate_session(session, operation(session, "answer", text="캐시를 사용하겠습니다.", document=document), START + 5_000)
        self.assertEqual(len(session["turns"]), 1)
        self.assertEqual(len(session["revisions"]), 1)
        self.assertEqual(result["turns"][-1]["revision"], 1)
        self.assertEqual((result["job"]["revision"], result["job"]["phase"]), (1, 0))
        self.assertEqual(result["elapsedMs"], 5_000)
        self.assertIsNone(result["activeSince"])
        document["notes"] = "client changed"
        self.assertEqual(result["revisions"][1]["document"]["notes"], "읽기가 쓰기보다 100배 많습니다.")

    def test_idempotency_precedes_version_and_status(self):
        session = fresh()
        value = operation(session, "answer", text="답변입니다.")
        accepted = mutate_session(session, value, START + 1_000)
        finished = mutate_session(accepted, operation(accepted, "finish"), START + 2_000)
        self.assertEqual(mutate_session(finished, value, START + 3_000), finished)
        self.rejects(409, mutate_session, finished, {**value, "text": "다른 답변"}, START + 3_000)
        self.rejects(409, mutate_session, accepted, operation(session, "save", document=empty_workspace()), START + 3_000)

    def test_same_document_save_and_pending_save_keep_job_input(self):
        session = fresh()
        saved = mutate_session(session, operation(session, "save", document=empty_workspace()), START + 100)
        self.assertEqual(len(saved["revisions"]), 1)
        answering = mutate_session(saved, operation(saved, "answer", text="설계를 설명합니다."), START + 200)
        changed = mutate_session(answering, operation(answering, "save", document={**empty_workspace(), "notes": "다음 설계"}), START + 300)
        self.assertEqual(len(changed["revisions"]), 2)
        self.assertEqual(changed["job"]["revision"], 0)
        self.assertEqual(changed["elapsedMs"], 200)
        self.assertIsNone(changed["activeSince"])

    def test_pending_ai_serializes_answers_but_finish_freezes_latest(self):
        session = fresh()
        answering = mutate_session(session, operation(session, "answer", text="저장한 답변"), START + 1_000)
        self.rejects(409, mutate_session, answering, operation(answering, "answer", text="두 번째"), START + 2_000)
        self.rejects(409, mutate_session, answering, operation(answering, "phase"), START + 2_000)
        finished = mutate_session(answering, operation(answering, "finish", document={**empty_workspace(), "notes": "최종 설계"}), START + 2_000)
        self.assertEqual(finished["status"], "FINISHING")
        self.assertEqual(finished["frozenRevision"], 1)
        self.assertEqual(finished["job"]["id"], answering["job"]["id"])
        self.assertEqual(sum(turn["role"] == "user" for turn in finished["turns"]), 1)
        self.rejects(409, mutate_session, finished, operation(finished, "save", document=empty_workspace()), START + 3_000)

    def test_finish_and_phase_jobs(self):
        session = fresh()
        finished = mutate_session(session, operation(session, "finish"), START + 500)
        self.assertEqual(finished["status"], "EVALUATING")
        self.assertEqual(finished["job"]["kind"], "evaluation")
        self.assertEqual(finished["job"]["revision"], finished["frozenRevision"])
        self.assertIsNone(finished["activeSince"])
        phased = mutate_session(session, operation(session, "phase"), START + 500)
        self.assertEqual((phased["phase"], phased["job"]["phase"], len(phased["turns"])), (1, 1, 1))
        self.rejects(400, validate_mutation, operation(session, "phase", phase=4))
        last = {**session, "phase": 4}
        self.rejects(409, mutate_session, last, operation(last, "phase"), START + 500)

    def test_timer_excludes_ai_wait_and_stops_at_sixty_minutes(self):
        session = fresh()
        answering = mutate_session(session, operation(session, "answer", text="답변"), START + 10_000)
        self.assertEqual(elapsed_at(answering, START + 120_000), 10_000)
        resumed = {**answering, "job": None, "activeSince": START + 120_000}
        self.assertEqual(elapsed_at(resumed, START + 125_000), 15_000)
        self.assertEqual(elapsed_at(session, START + MAX_DURATION_MS + 1_000), MAX_DURATION_MS)
        self.rejects(409, mutate_session, session, operation(session, "answer", text="늦은 답변"), START + MAX_DURATION_MS)
        finished = mutate_session(session, operation(session, "finish"), START + MAX_DURATION_MS + 1_000)
        self.assertEqual(finished["elapsedMs"], MAX_DURATION_MS)
        backwards = mutate_session(session, operation(session, "save", document=empty_workspace()), 500)
        self.assertEqual((backwards["activeSince"], backwards["updatedAt"], backwards["elapsedMs"]), (START, START, 0))

    def test_interview_retry_preserves_answer_and_original_job_revision(self):
        session = fresh()
        answering = mutate_session(session, operation(session, "answer", text="한 번만 저장"), START + 1_000)
        answering["job"].update(status="failed", error="provider failed", responseId="old-response")
        saved = mutate_session(answering, operation(answering, "save", document={**empty_workspace(), "notes": "나중 수정"}), START + 1_100)
        retried = mutate_session(saved, operation(saved, "retry"), START + 1_200)
        self.assertEqual(sum(turn["role"] == "user" for turn in retried["turns"]), 1)
        self.assertEqual((retried["job"]["revision"], retried["job"]["status"]), (0, "queued"))
        self.assertNotIn("responseId", retried["job"])

    def test_evaluation_retry_keeps_frozen_records_and_prevents_editing(self):
        session = fresh()
        finished = mutate_session(session, operation(session, "finish", document={**empty_workspace(), "notes": "확정본"}), START + 1_000)
        finished["status"] = "EVALUATION_FAILED"
        finished["job"]["status"] = "failed"
        self.rejects(409, mutate_session, finished, operation(finished, "save", document=empty_workspace()), START + 2_000)
        retried = mutate_session(finished, operation(finished, "retry"), START + 2_000)
        self.assertEqual((retried["status"], retried["frozenRevision"]), ("EVALUATING", 1))
        self.assertEqual(retried["revisions"], finished["revisions"])
        self.assertEqual(retried["turns"], finished["turns"])

    def test_model_and_operation_budgets_reserve_evaluation(self):
        session = fresh()
        session["usage"]["calls"] = 37
        self.rejects(429, mutate_session, session, operation(session, "answer", text="추가 질문"), START + 1_000)
        finished = mutate_session(session, operation(session, "finish"), START + 1_000)
        finished["status"] = "EVALUATION_FAILED"
        finished["job"]["status"] = "failed"
        finished["usage"]["calls"] = 40
        self.rejects(429, mutate_session, finished, operation(finished, "retry"), START + 2_000)
        session = fresh()
        session["operations"] = {f"old-{index}": {"hash": "old"} for index in range(497)}
        self.rejects(429, mutate_session, session, operation(session, "save", document=empty_workspace()), START + 1_000)
        finished = mutate_session(session, operation(session, "finish"), START + 1_000)
        self.assertEqual(len(finished["operations"]), 498)
        finished["status"] = "EVALUATION_FAILED"
        finished["job"]["status"] = "failed"
        retried = mutate_session(finished, operation(finished, "retry"), START + 2_000)
        self.assertEqual(len(retried["operations"]), 499)

    def test_answer_and_revision_limits(self):
        session = fresh()
        session["turns"] += [{"id": f"u-{index}", "role": "user", "text": "답변", "at": START, "revision": 0, "phase": 0} for index in range(30)]
        self.rejects(409, mutate_session, session, operation(session, "answer", text="31번째"), START + 1_000)
        session["revisions"] = [{"id": index, "at": START, "document": empty_workspace()} for index in range(100)]
        self.rejects(409, mutate_session, session, operation(session, "save", document={**empty_workspace(), "notes": "101번째"}), START + 1_000)
        self.assertEqual(mutate_session(session, operation(session, "finish"), START + 1_000)["frozenRevision"], 99)

    def test_strict_validation_and_canvas_references(self):
        node = {"id": "n1", "position": {"x": 0, "y": 0}, "data": {"label": "API", "description": ""}}
        invalid_documents = [
            {**empty_workspace(), "nodes": [node], "edges": [{"id": "e1", "source": "n1", "target": "missing"}]},
            {**empty_workspace(), "nodes": [node, node]},
            {**empty_workspace(), "nodes": [node], "edges": [{"id": "n1", "source": "n1", "target": "n1"}]},
            {**empty_workspace(), "nodes": [{**node, "position": {"x": float("inf"), "y": 0}}]},
            {**empty_workspace(), "notes": "x" * 12_001},
            {**empty_workspace(), "nodes": [{**node, "id": f"n{index}"} for index in range(41)]},
            {**empty_workspace(), "hidden": True},
        ]
        for value in invalid_documents:
            self.rejects(400, validate_workspace, value)
        for value in [operation(fresh(), "answer", text="x" * 8_001), operation(fresh(), "retry", requestId="__proto__"), operation(fresh(), "retry", version=True), operation(fresh(), "retry", version="0"), operation(fresh(), "phase", document=None), operation(fresh(), "retry", version=10 ** 1000)]:
            self.rejects(400, validate_mutation, value)
        self.assertEqual(validate_mutation(operation(fresh(), "retry", version=0.0))["version"], 0)
        self.assertEqual(validate_create({"problemId": "payment-system", "requestId": str(uuid4())})["problemId"], "payment-system")
        self.rejects(400, validate_create, {"problemId": "../missing", "requestId": str(uuid4())})

    def test_utf16_lengths_and_js_whitespace(self):
        self.assertEqual(utf16_len("한😀"), 3)
        validate_workspace({**empty_workspace(), "notes": "😀" * 6_000})
        self.rejects(400, validate_workspace, {**empty_workspace(), "notes": "😀" * 6_001})
        value = validate_mutation(operation(fresh(), "answer", text="\ufeff  😀" + "😀" * 3_999 + "\u00a0"))
        self.assertEqual(utf16_len(value["text"]), 8_000)
        self.rejects(400, validate_mutation, operation(fresh(), "answer", text="😀" * 4_001))
        self.assertEqual(validate_mutation(operation(fresh(), "answer", text="\u0085"))["text"], "\u0085")

    def test_hashes_match_existing_typescript_unicode_and_float_fixtures(self):
        # Captured from lib/domain.ts mutateSession, not a second Python implementation.
        vectors = [(1e-7, -0.0, "a243d3fdbbd963fbc1f15f50b16151013bc9b9872b022a8c5352e24313691ee8"),
                   (1e-6, 1_000_000.0, "e1acedd14ae8e4f1ea375b7e3ea1221e292ff4a348c479a6cf65d0c1f5648080"),
                   (0.00012345678901234567, -999999.9999999999, "2d5bae45a1ecdb0b68edeae4344ca9986c9fae2100e100d91751acd756dcb1af"),
                   (5e-324, 1.0000000000000002, "15e482741429aa549f88bd38bc061a487c7e7f79855cf1c506a75b0428df98b7")]
        for x, y, expected in vectors:
            value = {"action": "answer", "requestId": "12345678-1234-1234-1234-123456789abc", "version": 0.0, "text": '\ufeff  한글 😀 "quote"\n끝\u00a0', "document": {"notes": "서로게이트 \ud800와 😀", "api": "\u2028\u2029", "data": "", "nodes": [{"id": "n", "position": {"x": x, "y": y}, "data": {"label": "API", "description": ""}}], "edges": []}}
            result = mutate_session(fresh(), value, 2000)
            self.assertEqual(result["operations"][value["requestId"]]["hash"], expected)
            result["operations"][value["requestId"]]["hash"] = expected
            result["status"] = "COMPLETED"
            self.assertEqual(mutate_session(result, value, 3000), result)
        self.assertEqual(js_stringify({"x": 1.0, "y": -0.0}), '{"x":1,"y":0}')

    def test_reports_require_unique_criteria_and_compute_weighted_scores(self):
        session, raw = reporting_fixture()
        report = validate_report(json.dumps(raw), session)
        self.assertEqual((report["overall"], report["coverage"]), (80, 100))
        raw["criteria"][0]["criterion"] = "capacity"
        self.rejects(502, validate_report, raw, session)

    def test_unobserved_criteria_reduce_coverage_without_overall(self):
        session, raw = reporting_fixture()
        raw["criteria"][2].update(score=None, status="not_observed", evidence=[])
        report = validate_report(raw, session)
        self.assertEqual(report["coverage"], 75)
        self.assertIsNone(report["overall"])
        raw["criteria"][2]["score"] = 1
        self.rejects(502, validate_report, raw, session)

    def test_report_rejects_assistant_mismatched_and_invented_evidence(self):
        session, raw = reporting_fixture()
        source = deepcopy(raw["criteria"][0]["evidence"][0])
        for evidence in [{**source, "turnId": session["turns"][0]["id"], "revision": 0, "quote": "안녕하세요."}, {**source, "revision": 0}, {**source, "quote": "원문에 없는 설계입니다."}, {"turnId": None, "revision": 999, "elementId": "cache", "quote": "Redis"}]:
            raw["criteria"][0]["evidence"][0] = evidence
            self.rejects(502, validate_report, raw, session)

    def test_canvas_evidence_and_freeze_boundary(self):
        session, raw = reporting_fixture()
        raw["criteria"][0]["evidence"][0] = {"turnId": None, "revision": 1, "elementId": "cache", "quote": "Redis"}
        self.assertEqual(validate_report(raw, session)["overall"], 80)
        raw["criteria"][0]["evidence"][0]["elementId"] = "missing"
        self.rejects(502, validate_report, raw, session)
        raw["criteria"][0]["evidence"][0] = {"turnId": None, "revision": 1, "elementId": None, "quote": "조회 캐시 TTL"}
        self.assertEqual(validate_report(raw, session)["overall"], 80)
        session["revisions"].append({"id": 2, "at": START + 5_000, "document": {**empty_workspace(), "notes": "나중 변경"}})
        raw["criteria"][0]["evidence"][0] = {"turnId": None, "revision": 2, "elementId": None, "quote": "나중 변경"}
        self.rejects(502, validate_report, raw, session)

    def test_report_rejects_extra_aggregates_scores_and_excessive_lists(self):
        session, raw = reporting_fixture()
        self.rejects(502, validate_report, {**raw, "overall": 100, "coverage": 100}, session)
        self.rejects(502, validate_report, {**raw, "improvements": ["1", "2", "3", "4"]}, session)
        raw["criteria"][0]["score"] = 0
        self.rejects(502, validate_report, raw, session)
        raw["criteria"][0]["score"] = True
        self.rejects(502, validate_report, raw, session)
        self.rejects(502, validate_report, '{"summary": NaN}', session)
        self.rejects(502, validate_report, "😀" * 50_001, session)

    def test_unlabeled_edges_require_exact_endpoints(self):
        session, raw = reporting_fixture()
        document = session["revisions"][1]["document"]
        document["nodes"].append({"id": "database", "position": {"x": 100, "y": 0}, "data": {"label": "DB", "description": ""}})
        document["edges"].append({"id": "cache-db", "source": "cache", "target": "database"})
        raw["criteria"][2]["evidence"] = [{"turnId": None, "revision": 1, "elementId": "cache-db", "quote": "cache"}]
        for quote in ["cache", "database"]:
            raw["criteria"][2]["evidence"][0]["quote"] = quote
            self.assertEqual(validate_report(raw, session)["overall"], 80)
        for quote in ["data", "cache → database", "Redis", "unrelated"]:
            raw["criteria"][2]["evidence"][0]["quote"] = quote
            self.rejects(502, validate_report, raw, session)
        document["edges"][0]["label"] = "캐시 미스 조회"
        raw["criteria"][2]["evidence"][0]["quote"] = "캐시 미스"
        self.assertEqual(validate_report(raw, session)["overall"], 80)
        raw["criteria"][2]["evidence"][0]["quote"] = "database"
        self.rejects(502, validate_report, raw, session)


if __name__ == "__main__":
    unittest.main()
