"""Validate assessment structure and every quote against frozen candidate evidence."""
from __future__ import annotations

import math

from .session import CRITERIA, WEIGHTS, DomainError
from .validation import js_trim, parse_json, utf16_len, validate_list, validate_number, validate_object, validate_string

REPORT_OUTPUT_LIMIT = 100_000


def _string_schema(maximum: int, nullable: bool = False) -> dict:
    return {"type": ["string", "null"] if nullable else "string", "minLength": 1, "maxLength": maximum}


report_schema = {
    "type": "object", "additionalProperties": False,
    "properties": {
        "summary": _string_schema(4_000),
        "criteria": {"type": "array", "minItems": 6, "maxItems": 6, "items": {
            "type": "object", "additionalProperties": False,
            "properties": {
                "criterion": {"type": "string", "enum": list(CRITERIA)},
                "score": {"type": ["integer", "null"], "enum": [1, 2, 3, 4, 5, None]},
                "status": {"type": "string", "enum": ["observed", "not_observed"]},
                "reason": _string_schema(2_000),
                "evidence": {"type": "array", "maxItems": 5, "items": {
                    "type": "object", "additionalProperties": False,
                    "properties": {"turnId": _string_schema(80, True), "revision": {"type": ["integer", "null"], "minimum": 0}, "elementId": _string_schema(80, True), "quote": _string_schema(2_000)},
                    "required": ["turnId", "revision", "elementId", "quote"],
                }},
            },
            "required": ["criterion", "score", "status", "reason", "evidence"],
        }},
        "strengths": {"type": "array", "maxItems": 3, "items": _string_schema(1_000)},
        "improvements": {"type": "array", "maxItems": 3, "items": _string_schema(1_000)},
    },
    "required": ["summary", "criteria", "strengths", "improvements"],
}
REPORT_SCHEMA = reportSchema = report_schema


def _validate_result(value) -> dict:
    value = validate_object(value, {"summary", "criteria", "strengths", "improvements"})
    criteria = []
    for assessment in validate_list(value["criteria"], 6, 6):
        assessment = validate_object(assessment, {"criterion", "score", "status", "reason", "evidence"})
        if assessment["criterion"] not in CRITERIA or assessment["status"] not in ("observed", "not_observed"):
            raise ValueError("criterion")
        evidence = []
        for item in validate_list(assessment["evidence"], 5):
            item = validate_object(item, {"turnId", "revision", "elementId", "quote"})
            evidence.append({
                "turnId": None if item["turnId"] is None else validate_string(item["turnId"], 80, 1),
                "revision": None if item["revision"] is None else validate_number(item["revision"], 0, float("inf"), integer=True),
                "elementId": None if item["elementId"] is None else validate_string(item["elementId"], 80, 1),
                "quote": validate_string(item["quote"], 2_000, 1, trim=True),
            })
        criteria.append({"criterion": assessment["criterion"], "score": None if assessment["score"] is None else validate_number(assessment["score"], 1, 5, integer=True), "status": assessment["status"], "reason": validate_string(assessment["reason"], 2_000, 1, trim=True), "evidence": evidence})
    return {"summary": validate_string(value["summary"], 4_000, 1, trim=True), "criteria": criteria,
            "strengths": [validate_string(item, 1_000, 1, trim=True) for item in validate_list(value["strengths"], 3)],
            "improvements": [validate_string(item, 1_000, 1, trim=True) for item in validate_list(value["improvements"], 3)]}


def _contains(text: str, quote: str) -> bool:
    text_units = text.encode("utf-16-le", errors="surrogatepass")
    quote_units = quote.encode("utf-16-le", errors="surrogatepass")
    start = text_units.find(quote_units)
    while start != -1:
        if start % 2 == 0:
            return True
        start = text_units.find(quote_units, start + 1)
    return False


def _drawing_text(document: dict, element_id: str | None = None) -> str | None:
    raw = document.get("drawing")
    if not isinstance(raw, str):
        return None
    try:
        scene = parse_json(raw)
    except (ValueError, RecursionError):
        return None
    elements = scene.get("elements") if type(scene) is dict else None
    if type(elements) is not list:
        return None
    texts: dict[str, str] = {}
    for element in elements:
        if type(element) is not dict or element.get("isDeleted") is True or type(element.get("text")) is not str:
            continue
        identifier = element.get("id")
        container = element.get("containerId")
        if isinstance(identifier, str) and element_id == identifier:
            return element["text"]
        if isinstance(container, str):
            texts[container] = element["text"]
        elif isinstance(identifier, str):
            texts[identifier] = element["text"]
    if element_id is not None:
        return texts.get(element_id)
    return "\n".join(texts.values())


def _valid_evidence(evidence: dict, session: dict) -> bool:
    frozen = session["frozenRevision"]
    if frozen is None:
        return False
    if evidence["turnId"] is not None:
        turn = next((item for item in session["turns"] if item["id"] == evidence["turnId"] and item["role"] == "user"), None)
        return bool(turn and turn["revision"] <= frozen and evidence["elementId"] is None and (evidence["revision"] is None or evidence["revision"] == turn["revision"]) and _contains(turn["text"], evidence["quote"]))
    if evidence["revision"] is None or evidence["revision"] > frozen:
        return False
    revision = next((item for item in session["revisions"] if item["id"] == evidence["revision"]), None)
    if revision is None:
        return False
    document = revision["document"]
    if evidence["elementId"] is None:
        return (any(_contains(document[key], evidence["quote"]) for key in ("notes", "api", "data"))
                or _contains(_drawing_text(document) or "", evidence["quote"]))
    node = next((item for item in document["nodes"] if item["id"] == evidence["elementId"]), None)
    if node is not None:
        return any(_contains(node["data"][key], evidence["quote"]) for key in ("label", "description"))
    edge = next((item for item in document["edges"] if item["id"] == evidence["elementId"]), None)
    if edge is None:
        return _contains(_drawing_text(document, evidence["elementId"]) or "", evidence["quote"])
    label = edge.get("label", "")
    return _contains(label, evidence["quote"]) or not js_trim(label) and evidence["quote"] in (edge["source"], edge["target"])


def validate_report(raw, session: dict) -> dict:
    frozen = session["frozenRevision"]
    if frozen is None or not any(item["id"] == frozen for item in session["revisions"]):
        raise DomainError(502, "평가할 면접 기록이 확정되지 않았습니다.")
    if isinstance(raw, str):
        if utf16_len(raw) > REPORT_OUTPUT_LIMIT:
            raise DomainError(502, "평가 응답이 허용 크기를 초과했습니다.")
        try:
            raw = parse_json(raw)
        except (ValueError, RecursionError):
            raise DomainError(502, "평가 응답이 올바른 JSON이 아닙니다.") from None
    try:
        result = _validate_result(raw)
    except (DomainError, ValueError, OverflowError, TypeError):
        raise DomainError(502, "평가 응답 형식이 올바르지 않습니다.") from None
    if len({item["criterion"] for item in result["criteria"]}) != len(CRITERIA):
        raise DomainError(502, "평가 기준이 중복되거나 누락되었습니다.")
    for assessment in result["criteria"]:
        if assessment["status"] == "not_observed":
            if assessment["score"] is not None or assessment["evidence"]:
                raise DomainError(502, "관찰되지 않은 기준에는 점수나 근거를 부여할 수 없습니다.")
        elif assessment["score"] is None or not assessment["evidence"] or not all(_valid_evidence(item, session) for item in assessment["evidence"]):
            raise DomainError(502, "평가 근거가 실제 지원자 답변 또는 설계 기록과 일치하지 않습니다.")
    result["criteria"] = [next(item for item in result["criteria"] if item["criterion"] == criterion) for criterion in CRITERIA]
    result["coverage"] = sum(WEIGHTS[item["criterion"]] for item in result["criteria"] if item["status"] == "observed")
    result["overall"] = math.floor(sum(item["score"] / 5 * WEIGHTS[item["criterion"]] for item in result["criteria"]) + 0.5) if result["coverage"] == 100 else None
    return result
