from concurrent.futures import ThreadPoolExecutor
from copy import deepcopy
import hashlib
import json
from pathlib import Path
import sqlite3
import tempfile
import unittest
from unittest.mock import patch

from backend.core.migration import MigrationError, discover_legacy_databases, migrate_legacy_database
from backend.modules.interviews.repository import Store, history_summary, quota_key


DAY = 1_792_713_600_000


def document(id, owner="local_seedy", at=DAY):
    return {"id": id, "owner": owner, "version": 0, "createdAt": at, "updatedAt": at, "notes": "한글 원본 🙂"}


class StoreTests(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory()
        self.addCleanup(self.temporary.cleanup)
        self.path = Path(self.temporary.name) / "interviews.sqlite3"
        self.store = Store(self.path)

    def used(self, owner="local_seedy", at=DAY):
        with sqlite3.connect(self.path) as connection:
            row = connection.execute("SELECT count FROM daily_usage WHERE owner_day=?", (quota_key(owner, at),)).fetchone()
        return row[0] if row else 0

    def test_parallel_admission_is_atomic_and_replays_do_not_consume_quota(self):
        with ThreadPoolExecutor(max_workers=10) as pool:
            results = list(pool.map(lambda index: self.store.insert_session(document(f"session-{index}")), range(20)))
        self.assertEqual(sum(results), 10)
        self.assertEqual(self.used(), 10)
        sessions = self.store.list_sessions("local_seedy")
        self.assertEqual(len(sessions), 10)
        self.assertFalse(self.store.insert_session(sessions[0]))
        self.assertEqual(self.used(), 10)
        self.assertIsNone(self.store.find_session(sessions[0]["id"], "other"))
        self.assertEqual(self.path.stat().st_mode & 0o777, 0o600)

    def test_delete_does_not_refund_quota_or_reinsert_using_a_stale_token(self):
        for index in range(10):
            self.assertTrue(self.store.insert_session(document(f"session-{index}")))
        self.store.remove_session("session-9", "other")
        self.assertIsNotNone(self.store.find_session("session-9", "local_seedy"))
        self.store.remove_session("session-9", "local_seedy")
        self.assertFalse(self.store.insert_session(document("session-9")))
        self.assertEqual(self.used(), 10)

    def test_failed_insert_rolls_back_admission(self):
        with sqlite3.connect(self.path) as connection:
            connection.execute("CREATE TRIGGER reject_fixture BEFORE INSERT ON interviews WHEN NEW.id='rejected' BEGIN SELECT RAISE(ABORT,'fixture'); END")
        with self.assertRaises(sqlite3.IntegrityError):
            self.store.insert_session(document("rejected"))
        self.assertEqual(self.used(), 0)
        self.assertTrue(self.store.insert_session(document("accepted")))

    def test_quota_is_per_owner_and_resets_at_utc_midnight(self):
        before = 1_792_799_999_000
        after = before + 1000
        self.assertEqual(quota_key("owner", before), "owner:2026-10-23")
        self.assertEqual(quota_key("owner", after), "owner:2026-10-24")
        for index in range(10):
            self.assertTrue(self.store.insert_session(document(f"today-{index}", at=before)))
        self.assertFalse(self.store.insert_session(document("blocked", at=before)))
        self.assertTrue(self.store.insert_session(document("tomorrow", at=after)))
        self.assertTrue(self.store.insert_session(document("other-owner", "other", before)))

    def test_expired_quota_days_are_pruned_with_the_day_index(self):
        current = quota_key("local_seedy", DAY)
        with sqlite3.connect(self.path) as connection:
            connection.executemany(
                "INSERT INTO daily_usage(owner_day,count,token) VALUES(?,1,NULL)",
                [("local_seedy:2020-01-01",), ("other-owner:2020-01-01",), (current,)],
            )

        self.assertTrue(self.store.insert_session(document("quota-cleanup", at=DAY)))
        with sqlite3.connect(self.path) as connection:
            keys = {row[0] for row in connection.execute("SELECT owner_day FROM daily_usage")}
            self.assertEqual(connection.execute("SELECT count FROM daily_usage WHERE owner_day=?", (current,)).fetchone()[0], 2)
        self.assertEqual(keys, {current})

    def test_compare_and_swap_has_one_winner_and_enforces_storage_limit(self):
        original = document("same")
        self.store.insert_session(original)
        changed = [{**original, "version": 1, "updatedAt": DAY + index, "notes": str(index)} for index in range(1, 9)]
        with ThreadPoolExecutor(max_workers=8) as pool:
            outcomes = list(pool.map(lambda next: self.store.compare_and_swap(original, next), changed))
        self.assertEqual(sum(outcomes), 1)
        stored = self.store.find_session("same", "local_seedy")
        self.assertEqual(stored["version"], 1)
        huge = {**stored, "version": 2, "notes": "가" * 600_001}
        with self.assertRaisesRegex(ValueError, "storage limit"):
            self.store.compare_and_swap(stored, huge)
        self.assertEqual(self.store.find_session("same", "local_seedy"), stored)

    def test_list_returns_thirty_newest_owned_documents(self):
        for index in range(35):
            self.store.insert_session(document(f"session-{index}", at=DAY + index * 86_400_000))
        self.store.insert_session(document("private-other", owner="other", at=DAY + 50 * 86_400_000))
        sessions = self.store.list_sessions("local_seedy")
        self.assertEqual(len(sessions), 30)
        self.assertEqual(sessions[0]["id"], "session-34")
        self.assertEqual(sessions[-1]["id"], "session-5")

    def test_history_summaries_omit_payload_and_backfill_legacy_rows(self):
        session = document("history-summary")
        session["notes"] = "x" * 250_000
        self.assertTrue(self.store.insert_session(session))
        with sqlite3.connect(self.path) as connection:
            connection.execute("DELETE FROM interview_summaries WHERE id=?", (session["id"],))

        summary = self.store.list_session_summaries("local_seedy")[0]
        self.assertEqual(summary["id"], session["id"])
        self.assertNotIn("notes", summary)
        with sqlite3.connect(self.path) as connection:
            self.assertEqual(connection.execute("SELECT count(*) FROM interview_summaries").fetchone()[0], 1)

        previous = self.store.find_session(session["id"], "local_seedy")
        updated = deepcopy(previous)
        updated["version"] += 1
        updated["updatedAt"] += 1
        updated["elapsedMs"] = 3_000
        self.assertTrue(self.store.compare_and_swap(previous, updated))
        self.assertEqual(self.store.list_session_summaries("local_seedy")[0]["elapsedMs"], 3_000)

        self.store.remove_session(session["id"], "local_seedy")
        self.assertEqual(self.store.list_session_summaries("local_seedy"), [])
        with sqlite3.connect(self.path) as connection:
            self.assertEqual(connection.execute("SELECT count(*) FROM interview_summaries").fetchone()[0], 0)

    def test_poll_metadata_migrates_existing_summary_table_without_loading_future_sessions(self):
        path = Path(self.temporary.name) / "previous-schema.sqlite3"
        session = document("old-schema")
        session["job"] = {"id": "job-1", "kind": "interview", "status": "running", "responseId": "response-1",
                          "createdAt": DAY, "leaseUntil": DAY + 30_000, "attempt": 1}
        session["model"] = {"provider": "chatgpt", "id": "model-1"}
        with sqlite3.connect(path) as connection:
            connection.executescript("""
                CREATE TABLE interviews (id TEXT PRIMARY KEY NOT NULL, owner TEXT NOT NULL, version INTEGER NOT NULL,
                    created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, payload TEXT NOT NULL);
                CREATE TABLE interview_summaries (id TEXT PRIMARY KEY NOT NULL, payload TEXT NOT NULL);
            """)
            connection.execute("INSERT INTO interviews VALUES(?,?,?,?,?,?)", (
                session["id"], session["owner"], session["version"], session["createdAt"], session["updatedAt"], json.dumps(session),
            ))
            connection.execute("INSERT INTO interview_summaries VALUES(?,?)", (
                session["id"], json.dumps(history_summary(session)),
            ))

        store = Store(path)
        poll = store.find_poll_session(session["id"], session["owner"])
        self.assertEqual(poll["job"]["responseId"], "response-1")
        self.assertEqual(poll["model"]["id"], "model-1")
        with sqlite3.connect(path) as connection:
            columns = {row[1] for row in connection.execute("PRAGMA table_info(interview_summaries)")}
            self.assertIn("job_payload", columns)
            self.assertIsNotNone(connection.execute("SELECT job_payload FROM interview_summaries WHERE id=?", (session["id"],)).fetchone()[0])


class MigrationTests(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory()
        self.addCleanup(self.temporary.cleanup)
        self.root = Path(self.temporary.name)
        self.source = self.root / "legacy" / "state.sqlite"
        self.target = self.root / "new" / "interviews.sqlite3"

    def legacy(self):
        store = Store(self.source)
        for index in range(10):
            store.insert_session(document(f"legacy-{index}"))
        store.remove_session("legacy-9", "local_seedy")
        return store

    def test_backup_preserves_payloads_and_quota_without_changing_source(self):
        old = self.legacy()
        digest = hashlib.sha256(self.source.read_bytes()).digest()
        result = migrate_legacy_database(self.target, search_root=self.source.parent)
        self.assertEqual(result["status"], "migrated")
        self.assertEqual(hashlib.sha256(self.source.read_bytes()).digest(), digest)
        copied = Store(self.target)
        self.assertEqual(copied.list_sessions("local_seedy"), old.list_sessions("local_seedy"))
        self.assertFalse(copied.insert_session(document("quota-still-full")))
        self.assertEqual(self.target.stat().st_mode & 0o777, 0o600)
        self.assertFalse(list(self.target.parent.glob(".interviews-migration-*")))

    def test_backup_includes_committed_wal_data(self):
        self.legacy()
        source_connection = sqlite3.connect(self.source)
        self.addCleanup(source_connection.close)
        source_connection.execute("PRAGMA wal_autocheckpoint=0")
        source_connection.execute("UPDATE daily_usage SET count=8")
        source_connection.commit()
        self.assertTrue(Path(str(self.source) + "-wal").exists())
        digest = hashlib.sha256(self.source.read_bytes()).digest()
        migrate_legacy_database(self.target, self.source)
        with sqlite3.connect(self.target) as copied:
            self.assertEqual(copied.execute("SELECT count FROM daily_usage").fetchone()[0], 8)
        self.assertEqual(hashlib.sha256(self.source.read_bytes()).digest(), digest)

    def test_existing_target_is_never_replaced_or_rediscovered(self):
        self.legacy()
        existing = Store(self.target)
        existing.insert_session(document("target-owned"))
        with patch("backend.core.migration.discover_legacy_databases", side_effect=AssertionError("must not search")):
            self.assertEqual(migrate_legacy_database(self.target)["status"], "existing")
        self.assertEqual(existing.list_sessions("local_seedy")[0]["id"], "target-owned")

    def test_ambiguous_sources_require_an_explicit_selection(self):
        self.legacy()
        other = Store(self.root / "legacy" / "other.sqlite")
        other.insert_session(document("other-source"))
        with self.assertRaisesRegex(MigrationError, "SEOLGYE_LEGACY_DB_PATH"):
            migrate_legacy_database(self.target, search_root=self.source.parent)
        self.assertFalse(self.target.exists())
        self.assertEqual(migrate_legacy_database(self.target, self.source)["status"], "migrated")

    def test_unrelated_databases_are_not_selected_or_modified(self):
        self.source.parent.mkdir()
        with sqlite3.connect(self.source) as connection:
            connection.execute("CREATE TABLE interviews (id TEXT)")
            connection.execute("CREATE TABLE quotas (count INTEGER)")
        digest = self.source.read_bytes()
        self.assertEqual(discover_legacy_databases(self.source.parent), [])
        self.assertEqual(migrate_legacy_database(self.target, search_root=self.source.parent)["status"], "no_source")
        with self.assertRaises(MigrationError):
            migrate_legacy_database(self.target, self.source)
        self.assertEqual(self.source.read_bytes(), digest)
        self.assertFalse(self.target.exists())


if __name__ == "__main__":
    unittest.main()
