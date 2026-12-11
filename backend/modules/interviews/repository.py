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
CREATE TABLE IF NOT EXISTS daily_usage (
    owner_day TEXT PRIMARY KEY NOT NULL,
    count INTEGER NOT NULL DEFAULT 0,
    token TEXT
);
"""


def quota_key(owner: str, created_at: int) -> str:
    day = datetime.fromtimestamp(created_at / 1000, timezone.utc).date().isoformat()
    return f"{owner}:{day}"


def serialize(session: dict) -> str:
    payload = js_stringify(session)
    if len(payload.encode("utf-8")) > MAX_PAYLOAD_BYTES:
        raise ValueError("Session storage limit")
    return payload


class Store:
    def __init__(self, path: str | Path):
        self.path = Path(path).absolute()
        self.path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
        if self.path.is_symlink():
            raise ValueError("Database path must not be a symbolic link")
        with self._connection() as connection:
            connection.execute("PRAGMA journal_mode=WAL")
            connection.executescript(SCHEMA)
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

    def insert_session(self, session: dict) -> bool:
        payload = serialize(session)
        day = quota_key(session["owner"], session["createdAt"])
        with self._transaction() as connection:
            if connection.execute("SELECT 1 FROM interviews WHERE id=?", (session["id"],)).fetchone():
                return False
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
            return True

    def prune_sessions(self, owner: str, keep: int = MAX_STORED_SESSIONS) -> list[dict]:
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
        return removed

    def compare_and_swap(self, previous: dict, next: dict) -> bool:
        if next["id"] != previous["id"] or next["owner"] != previous["owner"]:
            raise ValueError("Session identity cannot change")
        payload = serialize(next)
        with self._connection() as connection:
            result = connection.execute(
                "UPDATE interviews SET version=?,updated_at=?,payload=? WHERE id=? AND owner=? AND version=?",
                (next["version"], next["updatedAt"], payload, previous["id"], previous["owner"], previous["version"]),
            )
            return result.rowcount == 1

    def remove_session(self, id: str, owner: str) -> None:
        with self._connection() as connection:
            connection.execute("DELETE FROM interviews WHERE id=? AND owner=?", (id, owner))
