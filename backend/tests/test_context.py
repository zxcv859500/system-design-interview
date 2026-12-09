import copy
import unittest

from backend.modules.interviews.domain.context import (COMPACTION_SCHEMA, SUMMARY_FIELDS, accept_compaction, context_records,
                             context_status, plan_compaction)
from backend.tests.factories import create_session
from backend.modules.interviews.domain import empty_workspace
from backend.modules.interviews.domain.validation import js_stringify, utf16_len


def summary(**overrides):
    return {**{field: "" for field in SUMMARY_FIELDS}, "decisions": "후보자는 캐시 TTL 60초를 가정했다.", **overrides}


def large_session(pairs=12, text_length=1800):
    state = create_session("context-test", "private-owner", "simple-url-shortener", 0)
    for number in range(1, pairs + 1):
        state["revisions"].append({"id": number, "at": number,
                                   "document": {**empty_workspace(), "notes": f"설계 {number}" * 50}})
        for role in ("user", "assistant"):
            state["turns"].append({"id": f"{role}-{number}", "role": role, "text": role + "가" * text_length,
                                    "at": number, "revision": number, "phase": 0})
    state["turns"].append({"id": "last-user", "role": "user", "text": "최신 질문", "at": 99,
                            "revision": pairs, "phase": 1})
    state["job"] = {"id": "job", "kind": "interview", "revision": pairs, "phase": 1}
    return state


class ContextTests(unittest.TestCase):
    def test_known_model_context_window_controls_trigger_with_a_request_size_cap(self):
        state = large_session()
        state["model"] = {"provider": "openrouter", "id": "vendor/small", "contextWindowTokens": 64_000}
        self.assertIsNotNone(plan_compaction(state))

        state["model"]["contextWindowTokens"] = 128_000
        self.assertIsNone(plan_compaction(state))

        very_large = large_session(30, 1800)
        very_large["model"] = {"provider": "gemini", "id": "gemini-test", "contextWindowTokens": 1_000_000}
        self.assertIsNotNone(plan_compaction(very_large))

    def test_small_context_and_insufficient_old_material_do_not_compact(self):
        for state in (large_session(2), large_session(12, 10)):
            self.assertIsNone(plan_compaction(state))
        state = large_session(5, 10)
        state["revisions"][-1]["document"]["notes"] = "큰 현재 문서" * 6000
        self.assertIsNone(plan_compaction(state))

    def test_compaction_preserves_recent_exchanges_and_selects_their_revisions(self):
        state = large_session()
        originals = copy.deepcopy((state["turns"], state["revisions"]))
        plan = plan_compaction(state)
        self.assertIsNotNone(plan)
        self.assertEqual(state["turns"][plan["throughTurnCount"] - 1]["role"], "assistant")
        self.assertGreaterEqual(len(state["turns"]) - plan["throughTurnCount"], 8)
        self.assertTrue(accept_compaction(state, plan, summary()))
        records = context_records(state)
        self.assertEqual(records["turns"][0]["role"], "user")
        self.assertEqual(records["turns"][-1]["text"], "최신 질문")
        expected_ids = {turn["revision"] for turn in records["turns"] if turn["role"] == "user"} | {12}
        self.assertEqual({revision["id"] for revision in records["revisions"]}, expected_ids)
        self.assertNotIn(1, expected_ids)
        self.assertEqual((state["turns"], state["revisions"]), originals)
        self.assertEqual(set(records["memory"]), {"throughTurnCount", "throughTurnId", "summary"})
        self.assertLessEqual(state["contextMemory"]["afterChars"] * 10, plan["beforeChars"] * 9)
        self.assertEqual(state["contextMemory"]["afterChars"], utf16_len(js_stringify(records)))
        self.assertNotIn("sourceHash", js_stringify(records))
        self.assertNotIn("private-owner", js_stringify(records))
        self.assertIsNone(plan_compaction(state))

    def test_rolling_summary_only_covers_new_prefix_once(self):
        state = large_session()
        self.assertTrue(accept_compaction(state, plan_compaction(state), summary()))
        old_count = state["contextMemory"]["throughTurnCount"]
        state["turns"].append({"id": "last-assistant", "role": "assistant", "text": "응답" * 1000,
                               "at": 100, "revision": 12, "phase": 1})
        for index in range(6):
            for role in ("user", "assistant"):
                state["turns"].append({"id": f"new-{role}-{index}", "role": role, "text": "새 기록" * 500,
                                       "at": 100 + index, "revision": 12, "phase": 1})
        plan = plan_compaction(state)
        self.assertGreaterEqual(plan["throughTurnCount"] - old_count, 4)
        self.assertTrue(accept_compaction(state, plan, summary(decisions="최신 결정을 기존 요약에 병합했다.")))
        self.assertEqual(state["contextMemory"]["compactions"], 2)
        self.assertFalse(accept_compaction(state, plan, summary()))
        self.assertEqual(state["contextMemory"]["compactions"], 2)

    def test_evaluation_always_uses_original_evidence(self):
        state = large_session()
        self.assertTrue(accept_compaction(state, plan_compaction(state), summary()))
        original = context_records(state, use_memory=False)
        state["job"]["kind"] = "evaluation"
        state["frozenRevision"] = 12
        records = context_records(state)
        self.assertNotIn("memory", records)
        self.assertEqual(records["turns"], original["turns"])
        self.assertEqual(records["revisions"], original["revisions"])
        self.assertEqual(records["frozenRevision"], 12)
        self.assertIsNone(plan_compaction(state))
        state["job"] = None
        state["status"] = "COMPLETED"
        self.assertNotIn("memory", context_records(state))

    def test_identical_design_revisions_are_sent_once_with_citation_aliases(self):
        state = create_session("dedupe-test", "private-owner", "simple-url-shortener", 0)
        unchanged = copy.deepcopy(state["revisions"][0]["document"])
        changed = {**empty_workspace(), "notes": "캐시 만료 정책"}
        state["revisions"].extend([
            {"id": 1, "at": 1, "document": unchanged},
            {"id": 2, "at": 2, "document": changed},
            {"id": 3, "at": 3, "document": copy.deepcopy(changed)},
        ])
        state["turns"].extend([
            {"id": "u0", "role": "user", "text": "기초 답변", "at": 0, "revision": 0, "phase": 0},
            {"id": "u1", "role": "user", "text": "첫 답변", "at": 1, "revision": 1, "phase": 0},
            {"id": "u2", "role": "user", "text": "두 번째 답변", "at": 2, "revision": 2, "phase": 1},
        ])
        state["job"] = {"id": "job", "kind": "interview", "revision": 3, "phase": 1}

        records = context_records(state)
        self.assertEqual([revision["id"] for revision in records["revisions"]], [0, 3])
        self.assertEqual(records["revisions"][0]["equivalentRevisions"], [1])
        self.assertEqual(records["revisions"][1]["equivalentRevisions"], [2])
        self.assertEqual(records["currentRevision"], 3)
        self.assertEqual(len(records["revisions"]), 2)

    def test_tampered_or_stale_cache_falls_back_without_dropping_records(self):
        base = large_session()
        self.assertTrue(accept_compaction(base, plan_compaction(base), summary()))
        changes = [lambda s: s["contextMemory"].update(sourceHash="bad"),
                   lambda s: s["contextMemory"].update(throughTurnCount=True),
                   lambda s: s["contextMemory"].update(schemaVersion=True),
                   lambda s: s["contextMemory"].update(summary={"decisions": "bad shape"}),
                   lambda s: s["contextMemory"].update(afterChars=10**9),
                   lambda s: s["turns"][1].update(text="changed source"),
                   lambda s: s["revisions"][1]["document"].update(notes="changed snapshot"),
                   lambda s: s.update(promptVersion="new-policy")]
        for change in changes:
            state = copy.deepcopy(base)
            change(state)
            with self.subTest(change=change):
                self.assertNotIn("memory", context_records(state))
                self.assertEqual(len(context_records(state)["turns"]), len(state["turns"]))
                self.assertIsNone(context_status(state))

    def test_changed_source_rejects_pending_summary_but_unreferenced_edits_do_not(self):
        state = large_session()
        plan = plan_compaction(state)
        state["turns"][1]["text"] += "변경"
        self.assertFalse(accept_compaction(state, plan, summary()))
        self.assertNotIn("contextMemory", state)
        state = large_session()
        plan = plan_compaction(state)
        state["revisions"].append({"id": 99, "at": 100, "document": {**empty_workspace(), "notes": "미제출 초안"}})
        self.assertTrue(accept_compaction(state, plan, summary()))
        self.assertEqual(context_records(state)["currentRevision"], 12)
        self.assertNotIn(99, [revision["id"] for revision in context_records(state)["revisions"]])

    def test_invalid_or_oversized_summary_does_not_replace_existing_memory(self):
        state = large_session()
        plan = plan_compaction(state)
        for invalid in (None, {}, {**summary(), "extra": "x"}, summary(decisions=3),
                        summary(decisions="😀" * 751), {field: "가" * 1100 for field in SUMMARY_FIELDS},
                        {field: "" for field in SUMMARY_FIELDS}):
            with self.subTest(summary=invalid):
                self.assertFalse(accept_compaction(state, plan, invalid))
                self.assertNotIn("contextMemory", state)
        self.assertTrue(accept_compaction(state, plan, summary()))
        previous = copy.deepcopy(state["contextMemory"])
        self.assertFalse(accept_compaction(state, plan, summary(decisions="x" * 1600)))
        self.assertEqual(state["contextMemory"], previous)

    def test_insufficient_savings_keeps_prior_context(self):
        state = large_session()
        state["revisions"][-1]["document"]["notes"] = "현재 문서" * 100_000
        plan = plan_compaction(state)
        self.assertIsNotNone(plan)
        self.assertFalse(accept_compaction(state, plan, summary()))
        self.assertNotIn("contextMemory", state)

    def test_public_status_exposes_only_counters_and_schema_is_strict(self):
        state = large_session()
        self.assertIsNone(context_status(state))
        self.assertTrue(accept_compaction(state, plan_compaction(state), summary()))
        status = context_status(state)
        self.assertEqual(set(status), {"compactions", "summarizedTurns", "beforeChars", "afterChars"})
        self.assertEqual(status["compactions"], 1)
        self.assertFalse(COMPACTION_SCHEMA["additionalProperties"])
        self.assertFalse(COMPACTION_SCHEMA["properties"]["summary"]["additionalProperties"])

    def test_missing_referenced_revision_is_never_silently_omitted(self):
        state = large_session()
        self.assertTrue(accept_compaction(state, plan_compaction(state), summary()))
        state["revisions"] = state["revisions"][2:]
        with self.assertRaises(ValueError):
            context_records(state)
