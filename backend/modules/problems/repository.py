"""SQLite problem catalog with immutable versions and JSON seed synchronization."""
from contextlib import contextmanager
import json
import os
from pathlib import Path
import sqlite3
from backend.core.json import js_stringify
from .seeds import ProblemSeeds, validate_seeds

SCHEMA = """
CREATE TABLE IF NOT EXISTS problem_versions (
    problem_id TEXT NOT NULL,
    version TEXT NOT NULL,
    public_payload TEXT NOT NULL,
    private_payload TEXT NOT NULL,
    PRIMARY KEY (problem_id, version)
);
CREATE TABLE IF NOT EXISTS problem_catalog (
    problem_id TEXT PRIMARY KEY NOT NULL,
    version TEXT NOT NULL,
    position INTEGER NOT NULL,
    FOREIGN KEY (problem_id, version) REFERENCES problem_versions(problem_id, version)
);
CREATE TABLE IF NOT EXISTS problem_sets (
    id TEXT PRIMARY KEY NOT NULL,
    payload TEXT NOT NULL,
    position INTEGER NOT NULL
);
"""


class SQLiteProblemRepository:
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
            connection.execute("PRAGMA foreign_keys=ON")
            yield connection
        finally:
            connection.close()

    def synchronize(self, seeds: ProblemSeeds) -> None:
        validate_seeds(seeds)
        private = {p["problem_id"]: p for p in seeds.private}
        with self._connection() as connection:
            connection.execute("BEGIN IMMEDIATE")
            try:
                for problem in seeds.public:
                    values = (problem["id"], problem["version"], js_stringify(problem, sort_keys=True),
                              js_stringify(private[problem["id"]], sort_keys=True))
                    previous = connection.execute("SELECT public_payload,private_payload FROM problem_versions WHERE problem_id=? AND version=?", values[:2]).fetchone()
                    if previous is not None and tuple(previous) != values[2:]:
                        raise ValueError(f"Seed content changed without a version bump: {problem['id']} {problem['version']}")
                    connection.execute("INSERT OR IGNORE INTO problem_versions VALUES(?,?,?,?)", values)
                # Only current visibility/order is replaced. Old versions stay available for interviews.
                connection.execute("DELETE FROM problem_catalog")
                connection.executemany("INSERT INTO problem_catalog VALUES(?,?,?)", [(p["id"], p["version"], i) for i, p in enumerate(seeds.public)])
                connection.execute("DELETE FROM problem_sets")
                connection.executemany("INSERT INTO problem_sets VALUES(?,?,?)", [(s["id"], js_stringify(s), i) for i, s in enumerate(seeds.sets)])
                connection.execute("COMMIT")
            except BaseException:
                connection.execute("ROLLBACK")
                raise

    def list_public_problems(self) -> list[dict]:
        with self._connection() as connection:
            rows = connection.execute("SELECT v.public_payload FROM problem_catalog c JOIN problem_versions v ON v.problem_id=c.problem_id AND v.version=c.version ORDER BY c.position").fetchall()
            return [json.loads(row[0]) for row in rows]

    def list_sets(self) -> list[dict]:
        with self._connection() as connection:
            return [json.loads(row[0]) for row in connection.execute("SELECT payload FROM problem_sets ORDER BY position")]

    def _get(self, problem_id: str, version: str | None, *, private: bool) -> dict | None:
        column = "private_payload" if private else "public_payload"
        with self._connection() as connection:
            if version is None:
                row = connection.execute(f"SELECT v.{column} FROM problem_catalog c JOIN problem_versions v ON v.problem_id=c.problem_id AND v.version=c.version WHERE c.problem_id=?", (problem_id,)).fetchone()
            else:
                row = connection.execute(f"SELECT {column} FROM problem_versions WHERE problem_id=? AND version=?", (problem_id, version)).fetchone()
            return json.loads(row[0]) if row else None

    def get_problem(self, problem_id: str, version: str | None = None) -> dict | None:
        return self._get(problem_id, version, private=False)

    def get_private_problem(self, problem_id: str, version: str | None = None) -> dict | None:
        return self._get(problem_id, version, private=True)
