"""Account identity rules and persistence outcomes; independent of HTTP and SQLite."""
import re
from backend.core.errors import DomainError

USERNAME_PATTERN = re.compile(r"[A-Za-z0-9_.-]{3,40}\Z")


class SetupComplete(Exception):
    pass


class SetupRequired(Exception):
    pass


class UsernameTaken(Exception):
    pass


def normalize_username(value) -> str:
    if not isinstance(value, str) or not USERNAME_PATTERN.fullmatch(value.strip()):
        raise DomainError(400, "아이디는 영문·숫자·밑줄·점·하이픈으로 3~40자 입력해 주세요.")
    return value.strip().lower()


def valid_password(value) -> bool:
    if not isinstance(value, str) or not 10 <= len(value) <= 128:
        return False
    try:
        value.encode("utf-8")
        return True
    except UnicodeError:
        return False


def public_user(user: dict) -> dict:
    return {key: user[key] for key in ("id", "username", "role", "preferredModel", "createdAt")}
