"""Copy a compatible local D1 database without writing to its source."""

import os
from pathlib import Path
import sqlite3
import tempfile
import time


from backend.core.paths import APP_DIRECTORY, DEFAULT_DB_PATH
DEFAULT_SEARCH_ROOT = APP_DIRECTORY / ".wrangler" / "state"
REQUIRED_COLUMNS = {
    "interviews": {"id", "owner", "version", "created_at", "updated_at", "payload"},
    "daily_usage": {"owner_day", "count", "token"},
}


class MigrationError(RuntimeError):
    pass


def _open_read_only(path: Path) -> sqlite3.Connection:
    connection = sqlite3.connect(path.resolve().as_uri() + "?mode=ro", uri=True, timeout=5)
    connection.execute("PRAGMA query_only=ON")
    return connection


def _compatible(connection: sqlite3.Connection) -> bool:
    for table, columns in REQUIRED_COLUMNS.items():
        row = connection.execute("SELECT type FROM sqlite_master WHERE name=?", (table,)).fetchone()
        if not row or row[0] != "table":
            return False
        actual = {column[1] for column in connection.execute(f"PRAGMA table_info({table})")}
        if actual != columns:
            return False
    return True


def discover_legacy_databases(search_root: str | Path) -> list[Path]:
    root = Path(search_root)
    if not root.exists():
        return []
    candidates = []
    for path in sorted(root.rglob("*")):
        if not path.is_file() or path.is_symlink() or path.suffix.lower() not in {".sqlite", ".sqlite3", ".db"}:
            continue
        connection = None
        try:
            connection = _open_read_only(path)
            if _compatible(connection):
                candidates.append(path.resolve())
        except sqlite3.Error:
            continue
        finally:
            if connection:
                connection.close()
    return candidates


def migrate_legacy_database(
    target: str | Path,
    source: str | Path | None = None,
    search_root: str | Path = DEFAULT_SEARCH_ROOT,
) -> dict:
    target = Path(target).absolute()
    if target.is_symlink():
        raise MigrationError("대상 데이터베이스에 심볼릭 링크를 사용할 수 없습니다.")
    if target.exists():
        if not target.is_file():
            raise MigrationError("대상 데이터베이스 경로가 파일이 아닙니다.")
        return {"status": "existing", "target": str(target)}

    if source is None:
        candidates = discover_legacy_databases(search_root)
        if len(candidates) > 1:
            raise MigrationError("이관 가능한 D1 데이터베이스가 여러 개입니다. SEOLGYE_LEGACY_DB_PATH 또는 --source로 원본 파일을 지정해 주세요.")
        if not candidates:
            return {"status": "no_source", "target": str(target)}
        source = candidates[0]
    source = Path(source).resolve()
    original = None
    temporary = None
    try:
        original = _open_read_only(source)
        if not _compatible(original):
            raise MigrationError("원본에 호환되는 interviews와 daily_usage 테이블이 없습니다.")
        target.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
        fd, name = tempfile.mkstemp(prefix=".interviews-migration-", suffix=".sqlite3", dir=target.parent)
        os.close(fd)
        temporary = Path(name)
        destination = sqlite3.connect(temporary)
        started = time.monotonic()

        def progress(_status, _remaining, _total):
            if time.monotonic() - started > 30:
                raise MigrationError("데이터베이스 이관 시간이 초과되었습니다. 기존 앱을 종료한 뒤 다시 시도해 주세요.")

        try:
            original.backup(destination, pages=128, progress=progress, sleep=0.05)
            if destination.execute("PRAGMA quick_check").fetchone() != ("ok",):
                raise MigrationError("복사된 데이터베이스의 무결성을 확인하지 못했습니다.")
        finally:
            destination.close()
        os.chmod(temporary, 0o600)
        with temporary.open("rb") as copied:
            os.fsync(copied.fileno())
        try:
            # Publish without replacing a target created by another process during the backup.
            os.link(temporary, target)
        except FileExistsError:
            return {"status": "existing", "target": str(target)}
        return {"status": "migrated", "source": str(source), "target": str(target)}
    except sqlite3.Error as error:
        raise MigrationError("원본 SQLite 데이터베이스를 읽거나 안전하게 복사하지 못했습니다.") from error
    finally:
        if original:
            original.close()
        if temporary:
            temporary.unlink(missing_ok=True)
