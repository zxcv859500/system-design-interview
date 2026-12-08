"""Provider identifiers and model selection value policy."""
import re
from typing import Any
from backend.core.validation import invalid, validate_object, validate_string

LEGACY_MODEL = {"provider": "chatgpt", "id": "gpt-6-astra"}

MODEL_ID_LIMITS = {"chatgpt": 128, "anthropic": 128, "gemini": 128, "openrouter": 160}

def validate_model(value: Any) -> dict:
    value = validate_object(value, {"provider", "id"})
    if value["provider"] not in ("chatgpt", "anthropic", "gemini", "openrouter"):
        invalid()
    identifier = validate_string(value["id"], MODEL_ID_LIMITS[value["provider"]], 1)
    if not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9._:-]*(?:/[A-Za-z0-9][A-Za-z0-9._:-]*)*", identifier):
        invalid()
    return {"provider": value["provider"], "id": identifier}
