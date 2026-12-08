"""Transactional account/session persistence alongside the interview SQLite tables."""
from __future__ import annotations

from contextlib import contextmanager
import json
import os
from pathlib import Path
import sqlite3
from uuid import uuid4

from backend.core.json import js_stringify
from .domain import SetupComplete, SetupRequired, UsernameTaken


SCHEMA = """
CREATE TABLE IF NOT EXISTS users (
    id TEXT PRIMARY KEY NOT NULL,
    username TEXT UNIQUE NOT NULL COLLATE NOCASE,
    password_hash TEXT NOT NULL,
    role TEXT NOT NULL CHECK(role IN ('admin', 'user')),
    preferred_model TEXT,
    created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS auth_sessions (
    token_hash TEXT PRIMARY KEY NOT NULL,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    expires_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS auth_sessions_user ON auth_sessions(user_id, expires_at);
CREATE INDEX IF NOT EXISTS auth_sessions_expiry ON auth_sessions(expires_at);
"""








class AccountRepository:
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
            connection.execute("PRAGMA foreign_keys=ON")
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

    @staticmethod
    def _user(row) -> dict | None:
        if row is None:
            return None
        return {
            "id": row["id"], "username": row["username"], "passwordHash": row["password_hash"],
            "role": row["role"], "preferredModel": json.loads(row["preferred_model"]) if row["preferred_model"] else None,
            "createdAt": row["created_at"],
        }

    def has_users(self) -> bool:
        with self._connection() as connection:
            return connection.execute("SELECT 1 FROM users LIMIT 1").fetchone() is not None

    def find_by_username(self, username: str) -> dict | None:
        with self._connection() as connection:
            return self._user(connection.execute("SELECT * FROM users WHERE username=?", (username,)).fetchone())

    def find_by_id(self, user_id: str) -> dict | None:
        with self._connection() as connection:
            return self._user(connection.execute("SELECT * FROM users WHERE id=?", (user_id,)).fetchone())

    @staticmethod
    def _insert_session(connection, user_id: str, token_hash: str, expires_at: int, now: int) -> None:
        connection.execute("DELETE FROM auth_sessions WHERE expires_at<=?", (now,))
        connection.execute("INSERT INTO auth_sessions(token_hash,user_id,expires_at) VALUES(?,?,?)",
                           (token_hash, user_id, expires_at))
        connection.execute(
            "DELETE FROM auth_sessions WHERE user_id=? AND token_hash NOT IN "
            "(SELECT token_hash FROM auth_sessions WHERE user_id=? ORDER BY expires_at DESC,rowid DESC LIMIT 8)",
            (user_id, user_id),
        )

    @staticmethod
    def _migrate_legacy_records(connection, user_id: str) -> None:
        tables = {row[0] for row in connection.execute("SELECT name FROM sqlite_master WHERE type='table'")}
        if "interviews" in tables:
            for row in connection.execute("SELECT id,payload FROM interviews WHERE owner=?", ("local_seedy",)).fetchall():
                payload = json.loads(row["payload"])
                payload["owner"] = user_id
                connection.execute("UPDATE interviews SET owner=?,payload=? WHERE id=? AND owner=?",
                                   (user_id, js_stringify(payload), row["id"], "local_seedy"))
        if "daily_usage" in tables:
            prefix = "local_seedy:"
            rows = connection.execute("SELECT owner_day,count,token FROM daily_usage WHERE substr(owner_day,1,?)=?",
                                      (len(prefix), prefix)).fetchall()
            for row in rows:
                target = user_id + ":" + row["owner_day"][len(prefix):]
                connection.execute(
                    "INSERT INTO daily_usage(owner_day,count,token) VALUES(?,?,?) "
                    "ON CONFLICT(owner_day) DO UPDATE SET count=daily_usage.count+excluded.count, "
                    "token=COALESCE(excluded.token,daily_usage.token)",
                    (target, row["count"], row["token"]),
                )
                connection.execute("DELETE FROM daily_usage WHERE owner_day=?", (row["owner_day"],))

    def create_user(self, username: str, password_hash: str, now: int, token_hash: str,
                    expires_at: int, *, first_admin: bool = False) -> dict:
        with self._transaction() as connection:
            initialized = connection.execute("SELECT 1 FROM users LIMIT 1").fetchone() is not None
            if first_admin and initialized:
                raise SetupComplete()
            if not first_admin and not initialized:
                raise SetupRequired()
            user_id = str(uuid4())
            try:
                connection.execute("INSERT INTO users(id,username,password_hash,role,created_at) VALUES(?,?,?,?,?)",
                                   (user_id, username, password_hash, "admin" if first_admin else "user", now))
            except sqlite3.IntegrityError as error:
                if connection.execute("SELECT 1 FROM users WHERE username=?", (username,)).fetchone():
                    raise UsernameTaken() from None
                raise error
            if first_admin:
                self._migrate_legacy_records(connection, user_id)
            self._insert_session(connection, user_id, token_hash, expires_at, now)
            return self._user(connection.execute("SELECT * FROM users WHERE id=?", (user_id,)).fetchone())

    def create_session(self, user_id: str, token_hash: str, expires_at: int, now: int) -> None:
        with self._transaction() as connection:
            self._insert_session(connection, user_id, token_hash, expires_at, now)

    def user_for_session(self, token_hash: str, now: int) -> dict | None:
        with self._connection() as connection:
            row = connection.execute(
                "SELECT users.* FROM auth_sessions JOIN users ON users.id=auth_sessions.user_id "
                "WHERE auth_sessions.token_hash=? AND auth_sessions.expires_at>?", (token_hash, now),
            ).fetchone()
            if row is None:
                connection.execute("DELETE FROM auth_sessions WHERE token_hash=? AND expires_at<=?", (token_hash, now))
            return self._user(row)

    def delete_session(self, token_hash: str) -> None:
        with self._connection() as connection:
            connection.execute("DELETE FROM auth_sessions WHERE token_hash=?", (token_hash,))

    def set_preference(self, user_id: str, model: dict | None) -> dict | None:
        with self._transaction() as connection:
            connection.execute("UPDATE users SET preferred_model=? WHERE id=?",
                               (None if model is None else js_stringify(model), user_id))
            return self._user(connection.execute("SELECT * FROM users WHERE id=?", (user_id,)).fetchone())
