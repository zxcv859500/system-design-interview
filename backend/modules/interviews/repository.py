"""SQLite persistence for the existing camelCase interview documents."""

from contextlib import contextmanager
from datetime import datetime, timezone
import json
import os
from pathlib import Path
import sqlite3

from backend.core.json import js_stringify
from .domain.session import MAX_STORED_SESSIONS


MAX_PAYLOAD_BYTES = 1_800_000
SCHEMA = """
CREATE TABLE IF NOT EXISTS interviews (
    id TEXT PRIMARY KEY NOT NULL,
    owner TEXT NOT NULL,
    version INTEGER NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    payload TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS interviews_owner_updated ON interviews(owner, updated_at);
CREATE INDEX IF NOT EXISTS interviews_owner_created ON interviews(owner, created_at DESC, id DESC);
CREATE TABLE IF NOT EXISTS interview_summaries (
    id TEXT PRIMARY KEY NOT NULL,
    payload TEXT NOT NULL,
    job_payload TEXT
);
CREATE TABLE IF NOT EXISTS daily_usage (
    owner_day TEXT PRIMARY KEY NOT NULL,
    count INTEGER NOT NULL DEFAULT 0,
    token TEXT
);
CREATE INDEX IF NOT EXISTS daily_usage_day ON daily_usage(substr(owner_day, -10));
"""


def quota_key(owner: str, created_at: int) -> str:
    day = datetime.fromtimestamp(created_at / 1000, timezone.utc).date().isoformat()
    return f"{owner}:{day}"


def serialize(session: dict) -> str:
    payload = js_stringify(session)
    if len(payload.encode("utf-8")) > MAX_PAYLOAD_BYTES:
        raise ValueError("Session storage limit")
    return payload


def history_summary(session: dict) -> dict:
    created_at = session.get("createdAt", 0)
    return {
        "id": session["id"],
        "problemId": session.get("problemId", ""),
        "problemVersion": session.get("problemVersion", ""),
        "timeMode": session.get("timeMode", "timed"),
        "status": session.get("status", "ACTIVE"),
        "phase": session.get("phase", 0),
        "elapsedMs": session.get("elapsedMs", 0),
        "createdAt": created_at,
        "updatedAt": session.get("updatedAt", created_at),
    }


def poll_metadata(session: dict) -> dict:
    return {
        "version": session.get("version", 0), "activeSince": session.get("activeSince"),
        "job": session.get("job"), "model": session.get("model"),
    }


class Store:
    def __init__(self, path: str | Path):
        self.path = Path(path).absolute()
        self.path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
        if self.path.is_symlink():
            raise ValueError("Database path must not be a symbolic link")
        with self._connection() as connection:
            connection.execute("PRAGMA journal_mode=WAL")
            connection.executescript(SCHEMA)
            summary_columns = {row[1] for row in connection.execute("PRAGMA table_info(interview_summaries)")}
            if "job_payload" not in summary_columns:
                connection.execute("ALTER TABLE interview_summaries ADD COLUMN job_payload TEXT")
        os.chmod(self.path, 0o600)

    @contextmanager
    def _connection(self):
        connection = sqlite3.connect(str(self.path), timeout=5, isolation_level=None)
        connection.row_factory = sqlite3.Row
        try:
            connection.execute("PRAGMA busy_timeout=5000")
            yield connection
        finally:
            connection.close()

    @contextmanager
    def _transaction(self):
        with self._connection() as connection:
            connection.execute("BEGIN IMMEDIATE")
            try:
                yield connection
                connection.execute("COMMIT")
            except BaseException:
                connection.execute("ROLLBACK")
                raise

    def find_session(self, id: str, owner: str) -> dict | None:
        with self._connection() as connection:
            row = connection.execute(
                "SELECT payload FROM interviews WHERE id=? AND owner=?", (id, owner)
            ).fetchone()
        return json.loads(row["payload"]) if row else None

    def list_sessions(self, owner: str) -> list[dict]:
        with self._connection() as connection:
            rows = connection.execute(
                "SELECT payload FROM interviews WHERE owner=? ORDER BY updated_at DESC LIMIT ?",
                (owner, MAX_STORED_SESSIONS),
            ).fetchall()
        return [json.loads(row["payload"]) for row in rows]

    def list_session_summaries(self, owner: str) -> list[dict]:
        with self._connection() as connection:
            rows = connection.execute(
                "SELECT i.id,s.payload AS summary FROM interviews i "
                "LEFT JOIN interview_summaries s ON s.id=i.id "
                "WHERE i.owner=? ORDER BY i.updated_at DESC LIMIT ?",
                (owner, MAX_STORED_SESSIONS),
            ).fetchall()
            result = []
            for row in rows:
                if row["summary"] is not None:
                    result.append(json.loads(row["summary"]))
                    continue
                legacy = connection.execute(
                    "SELECT payload FROM interviews WHERE id=? AND owner=?", (row["id"], owner)
                ).fetchone()
                if legacy is None:
                    continue
                session = json.loads(legacy["payload"])
                summary_payload = js_stringify(history_summary(session))
                job_payload = js_stringify(poll_metadata(session))
                connection.execute(
                    "INSERT OR IGNORE INTO interview_summaries(id,payload,job_payload) "
                    "SELECT ?,?,? WHERE EXISTS(SELECT 1 FROM interviews WHERE id=? AND owner=?)",
                    (row["id"], summary_payload, job_payload, row["id"], owner),
                )
                connection.execute(
                    "UPDATE interview_summaries SET payload=COALESCE(payload,?),job_payload=COALESCE(job_payload,?) "
                    "WHERE id=? AND EXISTS(SELECT 1 FROM interviews WHERE id=? AND owner=?)",
                    (summary_payload, job_payload, row["id"], row["id"], owner),
                )
                result.append(history_summary(session))
        return result

    def find_poll_session(self, id: str, owner: str) -> dict | None:
        query = (
            "SELECT s.payload AS summary,s.job_payload FROM interviews i "
            "LEFT JOIN interview_summaries s ON s.id=i.id WHERE i.id=? AND i.owner=?"
        )
        with self._connection() as connection:
            row = connection.execute(query, (id, owner)).fetchone()
            if row is None:
                return None
            if row["summary"] is not None and row["job_payload"] is not None:
                return {**json.loads(row["summary"]), **json.loads(row["job_payload"]), "owner": owner}

            legacy = connection.execute(
                "SELECT payload FROM interviews WHERE id=? AND owner=?", (id, owner)
            ).fetchone()
            if legacy is None:
                return None
            session = json.loads(legacy["payload"])
            summary_payload = js_stringify(history_summary(session))
            poll_payload = js_stringify(poll_metadata(session))
            connection.execute(
                "INSERT OR IGNORE INTO interview_summaries(id,payload,job_payload) "
                "SELECT ?,?,? WHERE EXISTS(SELECT 1 FROM interviews WHERE id=? AND owner=?)",
                (id, summary_payload, poll_payload, id, owner),
            )
            connection.execute(
                "UPDATE interview_summaries SET payload=COALESCE(payload,?),job_payload=COALESCE(job_payload,?) "
                "WHERE id=? AND EXISTS(SELECT 1 FROM interviews WHERE id=? AND owner=?)",
                (summary_payload, poll_payload, id, id, owner),
            )
            current = connection.execute(query, (id, owner)).fetchone()
            if current is None:
                return None
            return {**json.loads(current["summary"]), **json.loads(current["job_payload"]), "owner": owner}

    def insert_session(self, session: dict) -> bool:
        payload = serialize(session)
        day = quota_key(session["owner"], session["createdAt"])
        with self._transaction() as connection:
            if connection.execute("SELECT 1 FROM interviews WHERE id=?", (session["id"],)).fetchone():
                return False
            current_day = day.rsplit(":", 1)[-1]
            connection.execute(
                "DELETE FROM daily_usage WHERE substr(owner_day, -10) < ?", (current_day,)
            )
            connection.execute(
                "INSERT INTO daily_usage(owner_day,count,token) VALUES(?,0,NULL) "
                "ON CONFLICT(owner_day) DO UPDATE SET token=NULL", (day,)
            )
            reserved = connection.execute(
                "UPDATE daily_usage SET count=count+1,token=? WHERE owner_day=? AND count<10",
                (session["id"], day),
            )
            if reserved.rowcount != 1:
                return False
            connection.execute(
                "INSERT INTO interviews(id,owner,version,created_at,updated_at,payload) VALUES(?,?,?,?,?,?)",
                (session["id"], session["owner"], session["version"], session["createdAt"], session["updatedAt"], payload),
            )
            connection.execute(
                "INSERT INTO interview_summaries(id,payload,job_payload) VALUES(?,?,?)",
                (session["id"], js_stringify(history_summary(session)),
                 js_stringify(poll_metadata(session))),
            )
            return True

    def prune_sessions(self, owner: str, keep: int = MAX_STORED_SESSIONS) -> list[dict]:
        with self._connection() as connection:
            excess = connection.execute(
                "SELECT 1 FROM interviews WHERE owner=? LIMIT 1 OFFSET ?", (owner, keep)
            ).fetchone()
        if excess is None:
            return []
        with self._transaction() as connection:
            rows = connection.execute(
                "SELECT id,payload FROM interviews WHERE owner=? ORDER BY created_at DESC,id DESC LIMIT -1 OFFSET ?",
                (owner, keep),
            ).fetchall()
            removed = [json.loads(row["payload"]) for row in rows]
            connection.executemany(
                "DELETE FROM interviews WHERE id=? AND owner=?",
                [(row["id"], owner) for row in rows],
            )
            connection.executemany(
                "DELETE FROM interview_summaries WHERE id=?",
                [(row["id"],) for row in rows],
            )
        return removed

    def compare_and_swap(self, previous: dict, next: dict) -> bool:
        if next["id"] != previous["id"] or next["owner"] != previous["owner"]:
            raise ValueError("Session identity cannot change")
        payload = serialize(next)
        with self._transaction() as connection:
            result = connection.execute(
                "UPDATE interviews SET version=?,updated_at=?,payload=? WHERE id=? AND owner=? AND version=?",
                (next["version"], next["updatedAt"], payload, previous["id"], previous["owner"], previous["version"]),
            )
            if result.rowcount == 1:
                connection.execute(
                    "INSERT INTO interview_summaries(id,payload,job_payload) VALUES(?,?,?) "
                    "ON CONFLICT(id) DO UPDATE SET payload=excluded.payload,job_payload=excluded.job_payload",
                    (next["id"], js_stringify(history_summary(next)),
                     js_stringify(poll_metadata(next))),
                )
            return result.rowcount == 1

    def remove_session(self, id: str, owner: str) -> None:
        with self._transaction() as connection:
            deleted = connection.execute("DELETE FROM interviews WHERE id=? AND owner=?", (id, owner))
            if deleted.rowcount:
                connection.execute("DELETE FROM interview_summaries WHERE id=?", (id,))
