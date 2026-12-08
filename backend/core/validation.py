"""Strict JSON primitive validation shared by module boundaries."""
import math
from typing import Any
from backend.core.errors import DomainError
from backend.core.json import js_trim, utf16_len

MAX_SAFE_INTEGER = 9_007_199_254_740_991

def invalid() -> None:
    raise DomainError(400, "요청 형식 또는 설계 입력 한도를 확인해 주세요.")

def validate_object(value: Any, required: set[str], optional: set[str] | None = None) -> dict:
    if type(value) is not dict or not required <= value.keys() or not value.keys() <= required | (optional or set()):
        invalid()
    return value

def validate_string(value: Any, maximum: int, minimum: int = 0, *, trim: bool = False) -> str:
    if type(value) is not str:
        invalid()
    result = js_trim(value) if trim else value
    if not minimum <= utf16_len(result) <= maximum:
        invalid()
    return result

def validate_number(value: Any, minimum: int | float, maximum: int | float, *, integer: bool = False) -> int | float:
    if type(value) not in (int, float) or not minimum <= value <= maximum or not math.isfinite(value) or integer and value != math.trunc(value):
        invalid()
    return int(value) if integer else value

def validate_list(value: Any, maximum: int, minimum: int = 0) -> list:
    if type(value) is not list or not minimum <= len(value) <= maximum:
        invalid()
    return value
