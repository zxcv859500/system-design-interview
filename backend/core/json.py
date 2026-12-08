"""JSON and UTF-16 semantics shared with the browser; no domain dependencies."""
import json
import math
from decimal import Decimal
from typing import Any

JS_WHITESPACE = "\u0009\u000a\u000b\u000c\u000d\u0020\u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000\ufeff"

def utf16_len(value: str) -> int:
    return len(value.encode("utf-16-le", errors="surrogatepass")) // 2

def js_trim(value: str) -> str:
    return value.strip(JS_WHITESPACE)

def _json_string(value: str) -> str:
    value = value.encode("utf-16-le", errors="surrogatepass").decode("utf-16-le", errors="surrogatepass")
    result = json.dumps(value, ensure_ascii=False, separators=(",", ":"))
    return "".join(f"\\u{ord(char):04x}" if 0xD800 <= ord(char) <= 0xDFFF else char for char in result)

def _json_number(value: int | float) -> str:
    if not math.isfinite(value):
        return "null"
    if value == 0:
        return "0"
    if isinstance(value, int):
        return str(value)
    text = repr(value).lower()
    if 1e-6 <= abs(value) < 1e21:
        return format(Decimal(text), "f").rstrip("0").rstrip(".") if "." in format(Decimal(text), "f") else format(Decimal(text), "f")
    mantissa, exponent = text.split("e")
    exponent = int(exponent)
    return f"{mantissa.removesuffix('.0')}e{'+' if exponent >= 0 else ''}{exponent}"

def js_stringify(value: Any, *, sort_keys: bool = False) -> str:
    """Compact JSON, including JS number notation and well-formed surrogate escapes."""
    if value is None:
        return "null"
    if isinstance(value, bool):
        return "true" if value else "false"
    if isinstance(value, str):
        return _json_string(value)
    if isinstance(value, (int, float)):
        return _json_number(value)
    if isinstance(value, list):
        return "[" + ",".join(js_stringify(item, sort_keys=sort_keys) for item in value) + "]"
    if isinstance(value, dict):
        items = sorted(value.items()) if sort_keys else value.items()
        return "{" + ",".join(_json_string(key) + ":" + js_stringify(item, sort_keys=sort_keys) for key, item in items) + "}"
    raise TypeError("A JSON-compatible value is required")

def parse_json(value: str) -> Any:
    def reject_constant(_value: str):
        raise ValueError("Non-JSON numeric constant")
    return json.loads(value, parse_constant=reject_constant)
