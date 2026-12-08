"""Local database migration CLI; composition stays outside core utilities."""
import argparse
import json
import os
from backend.core.migration import DEFAULT_DB_PATH, migrate_legacy_database

def main() -> None:
    parser = argparse.ArgumentParser(description="기존 로컬 D1 기록을 새 SQLite 저장소로 복사합니다.")
    parser.add_argument("--source", default=os.environ.get("SEOLGYE_LEGACY_DB_PATH"))
    parser.add_argument("--target", default=os.environ.get("SEOLGYE_DB_PATH", str(DEFAULT_DB_PATH)))
    args = parser.parse_args()
    result = migrate_legacy_database(args.target, args.source)
    if result["status"] == "no_source":
        from backend.modules.interviews.repository import Store
        Store(args.target)
        result["status"] = "created"
    print(json.dumps(result, ensure_ascii=False))


if __name__ == "__main__":
    main()
