"""Stable project paths; module moves must not change the database or seed location."""
from pathlib import Path

APP_DIRECTORY = Path(__file__).resolve().parents[2]
DATA_DIRECTORY = APP_DIRECTORY / "data"
DEFAULT_DB_PATH = APP_DIRECTORY / ".local-backend" / "interviews.sqlite3"
