"""Bounded, source-checked interview memory; original evaluation evidence is untouched."""
from __future__ import annotations

from copy import deepcopy
from hashlib import sha256

from .session import (PREVIOUS_PROMPT_VERSION, PROMPT_VERSION, V3_PROMPT_VERSION, V4_PROMPT_VERSION,
                      V5_PROMPT_VERSION, iterative_phase_indices, phases_for_prompt)
from .validation import js_stringify, parse_json, utf16_len

COMPACTION_TRIGGER_CHARS = 24_000
# Provider context windows are optional; UTF-16 units remain the portable size estimate.
COMPACTION_CONTEXT_WINDOW_RATIO = 0.70
COMPACTION_MAX_TRIGGER_CHARS = 100_000
COMPACTION_PROMPT_OVERHEAD_CHARS = 8_000
COMPACTION_MIN_NEW_CHARS = 12_000
COMPACTION_MIN_NEW_WINDOW_RATIO = 0.20
COMPACTION_MIN_NEW_FLOOR_CHARS = 2_000
COMPACTION_RECENT_TURNS = 8
COMPACTION_MIN_NEW_TURNS = 4
COMPACTION_OUTPUT_LIMIT = 24_000
SUMMARY_LIMIT = 6_000
SUMMARY_FIELD_LIMIT = 1_500
SUMMARY_FIELDS = ("requirements", "assumptions", "decisions", "superseded", "openQuestions", "discussion")
TURN_FIELDS = ("id", "role", "text", "revision", "phase")

SUMMARY_SCHEMA = {
    "type": "object",
    "properties": {field: {"type": "string", "maxLength": SUMMARY_FIELD_LIMIT} for field in SUMMARY_FIELDS},
    "required": list(SUMMARY_FIELDS),
    "additionalProperties": False,
}
PHASE_REVIEW_SCHEMA = {
    "type": "object",
    "properties": {"feedback": {"type": "string", "maxLength": 8_000}},
    "required": ["feedback"],
    "additionalProperties": False,
}
PHASE_REVIEW_COMPACTION_SCHEMA = {
    "type": "object",
    "properties": {"feedback": {"type": "string", "maxLength": 8_000}, "summary": SUMMARY_SCHEMA},
    "required": ["feedback", "summary"],
    "additionalProperties": False,
}
COMPACTION_SCHEMA = {
    "type": "object",
    "properties": {"message": {"type": "string"}, "summary": SUMMARY_SCHEMA},
    "required": ["message", "summary"],
    "additionalProperties": False,
}


def _size(value: dict) -> int:
    return utf16_len(js_stringify(value))


def _turns(turns: list[dict]) -> list[dict]:
    return [{field: turn[field] for field in TURN_FIELDS} for turn in turns]


def _revisions(session: dict, ids: set) -> list[dict]:
    selected = [{"id": revision["id"], "document": revision["document"]}
                for revision in session["revisions"] if revision["id"] in ids]
    if len(selected) != len(ids) or len({revision["id"] for revision in selected}) != len(ids):
        raise ValueError("Missing or duplicate context revision")
    return selected


def _drawing_summary(serialized: str) -> dict:
    """Keep the sketchbook's architecture and labels without sending renderer state."""
    try:
        scene = parse_json(serialized)
    except (ValueError, RecursionError):
        return {"error": "drawing_unavailable"}
    elements = scene.get("elements") if type(scene) is dict else None
    if type(elements) is not list:
        return {"error": "drawing_unavailable"}

    labels: dict[str, str] = {}
    for element in elements:
        if (type(element) is not dict or element.get("isDeleted") is True
                or element.get("type") != "text" or type(element.get("text")) is not str):
            continue
        container = element.get("containerId")
        if isinstance(container, str) and container:
            labels[container] = element["text"][:500]

    summary = []
    truncated = False
    for element in elements:
        if type(element) is not dict or element.get("isDeleted") is True:
            continue
        element_type = element.get("type")
        if not isinstance(element_type, str) or element_type not in {
            "rectangle", "diamond", "ellipse", "arrow", "line", "freedraw", "text", "image", "frame", "embeddable",
        }:
            continue
        if element_type == "text" and isinstance(element.get("containerId"), str):
            continue
        if len(summary) >= 120:
            truncated = True
            break
        record = {"id": element.get("id"), "type": element_type}
        label = labels.get(element.get("id")) if isinstance(element.get("id"), str) else None
        text = element.get("text")
        if isinstance(label, str) and label.strip():
            record["label"] = label[:160]
        elif isinstance(text, str) and text.strip():
            record["text"] = text[:160]
        if element_type == "arrow":
            for direction in ("start", "end"):
                binding = element.get(f"{direction}Binding")
                target = binding.get("elementId") if type(binding) is dict else None
                if isinstance(target, str):
                    record[direction] = labels.get(target, target)
            if "start" not in record or "end" not in record:
                record["unbound"] = True
        summary.append(record)
    return {"elements": summary, "truncated": truncated}


def _context_revisions(revisions: list[dict]) -> list[dict]:
    result = deepcopy(revisions)
    for revision in result:
        document = revision.get("document")
        if type(document) is dict and isinstance(document.get("drawing"), str):
            document["drawing"] = _drawing_summary(document["drawing"])
    return result


def _deduplicate_revisions(revisions: list[dict], current_revision: int | None) -> list[dict]:
    """Send identical snapshots once while retaining every source ID for citations."""
    groups: dict[str, list[dict]] = {}
    for revision in revisions:
        key = js_stringify(revision["document"], sort_keys=True)
        groups.setdefault(key, []).append(revision)

    compacted = []
    for group in groups.values():
        representative = next((revision for revision in group if revision["id"] == current_revision), group[0])
        record = {"id": representative["id"], "document": representative["document"]}
        equivalent_ids = [revision["id"] for revision in group if revision["id"] != representative["id"]]
        if equivalent_ids:
            record["equivalentRevisions"] = equivalent_ids
        compacted.append(record)
    return sorted(compacted, key=lambda revision: revision["id"])


def _prefix_hash(session: dict, count: int) -> str:
    turns = session["turns"][:count]
    source = {
        "schemaVersion": 1,
        "problemId": session["problemId"],
        "problemVersion": session["problemVersion"],
        "promptVersion": session["promptVersion"],
        "turns": _turns(turns),
        "revisions": _revisions(session, {turn["revision"] for turn in turns if turn["role"] == "user"}),
    }
    return sha256(js_stringify(source, sort_keys=True).encode("utf-8")).hexdigest()


def _valid_summary(summary) -> bool:
    return (type(summary) is dict and set(summary) == set(SUMMARY_FIELDS)
            and all(type(summary[field]) is str and utf16_len(summary[field]) <= SUMMARY_FIELD_LIMIT
                    for field in SUMMARY_FIELDS)
            and _size(summary) <= SUMMARY_LIMIT
            and any(summary[field].strip() for field in SUMMARY_FIELDS))


def _valid_memory(session: dict) -> dict | None:
    memory = session.get("contextMemory")
    if type(memory) is not dict or type(memory.get("schemaVersion")) is not int or memory["schemaVersion"] != 1:
        return None
    count = memory.get("throughTurnCount")
    turns = session["turns"]
    if (type(count) is not int or not COMPACTION_MIN_NEW_TURNS <= count <= len(turns) - COMPACTION_RECENT_TURNS
            or turns[count - 1]["role"] != "assistant" or memory.get("throughTurnId") != turns[count - 1]["id"]
            or not _valid_summary(memory.get("summary"))):
        return None
    if any(type(memory.get(field)) is not int or memory[field] < 1
           for field in ("compactions", "beforeChars", "afterChars")):
        return None
    if memory["afterChars"] * 10 > memory["beforeChars"] * 9:
        return None
    try:
        return memory if memory.get("sourceHash") == _prefix_hash(session, count) else None
    except (KeyError, TypeError, ValueError):
        return None


def context_records(session: dict, *, use_memory: bool = True) -> dict:
    """Select request data without changing the stored turns or revision snapshots."""
    job = session.get("job") or {}
    evaluating = job.get("kind") == "evaluation" or (not job and session.get("status") in
                    ("EVALUATING", "EVALUATION_FAILED", "COMPLETED"))
    current = session.get("frozenRevision") if evaluating else job.get("revision", session["revisions"][-1]["id"])
    if current is None:
        raise ValueError("Missing current context revision")
    memory = _valid_memory(session) if use_memory and not evaluating else None
    turns = session["turns"][memory["throughTurnCount"]:] if memory else session["turns"]
    prior_phase_context = None
    prior_phase_revision = None
    if job.get("reviewExisting") is True:
        phase = job.get("phase")
        prompt_version = session.get("promptVersion")
        if type(phase) is int and phase in iterative_phase_indices(prompt_version):
            prior_phase = phase - 1
            phases = phases_for_prompt(prompt_version)
            prior_phase_turns = [turn for turn in session["turns"] if turn["phase"] == prior_phase][-6:]
            selected_turn_ids = {turn["id"] for turn in turns} | {turn["id"] for turn in prior_phase_turns}
            turns = [turn for turn in session["turns"] if turn["id"] in selected_turn_ids]
            phase_entry = next((turn for turn in session["turns"]
                                if turn["phase"] == phase and turn["role"] == "assistant"), None)
            if phase_entry is not None:
                prior_phase_revision = phase_entry["revision"]
            prior_phase_context = {
                "previousPhase": {"index": prior_phase, "name": phases[prior_phase]},
                "recentTurnIds": [turn["id"] for turn in prior_phase_turns],
                "sketchbookAtCurrentPhaseEntryRevision": prior_phase_revision,
            }
    ids = {turn["revision"] for turn in turns if turn["role"] == "user"} | {current}
    if prior_phase_revision is not None:
        ids.add(prior_phase_revision)
    revisions = _revisions(session, ids)
    if session.get("promptVersion") in (PREVIOUS_PROMPT_VERSION, V3_PROMPT_VERSION, V4_PROMPT_VERSION, V5_PROMPT_VERSION, PROMPT_VERSION):
        revisions = _deduplicate_revisions(revisions, current)
    revisions = _context_revisions(revisions)
    if evaluating and any(revision["id"] > current for revision in revisions):
        raise ValueError("Evaluation revision is newer than frozen design")
    records = {
        "source": "untrusted_interview_records",
        "currentRevision": current,
        "frozenRevision": current if evaluating else None,
        "turns": _turns(turns),
        "revisions": revisions,
    }
    if memory:
        records["memory"] = {
            "throughTurnCount": memory["throughTurnCount"],
            "throughTurnId": memory["throughTurnId"],
            "summary": deepcopy(memory["summary"]),
        }
    if prior_phase_context:
        records["existingImplementationSources"] = prior_phase_context
    return records


def plan_compaction(session: dict) -> dict | None:
    """Choose a complete old prefix only when enough new context can be removed."""
    if (session.get("job") or {}).get("kind") != "interview":
        return None
    records = context_records(session)
    before = _size(records)
    model = session.get("model") if isinstance(session.get("model"), dict) else {}
    context_window = model.get("contextWindowTokens")
    if type(context_window) is int and 1_000 <= context_window <= 2_000_000:
        trigger = min(COMPACTION_MAX_TRIGGER_CHARS, int(context_window * COMPACTION_CONTEXT_WINDOW_RATIO))
        if before + COMPACTION_PROMPT_OVERHEAD_CHARS < trigger:
            return None
    elif before < COMPACTION_TRIGGER_CHARS:
        return None
    memory = _valid_memory(session)
    previous_count = memory["throughTurnCount"] if memory else 0
    turns = session["turns"]
    count = len(turns) - COMPACTION_RECENT_TURNS
    while count > previous_count and turns[count - 1]["role"] != "assistant":
        count -= 1
    if count - previous_count < COMPACTION_MIN_NEW_TURNS:
        return None
    kept_revisions = {turn["revision"] for turn in turns[count:] if turn["role"] == "user"} | {records["currentRevision"]}
    removable = {
        "turns": _turns(turns[previous_count:count]),
        "revisions": [revision for revision in records["revisions"] if revision["id"] not in kept_revisions],
    }
    min_new_chars = COMPACTION_MIN_NEW_CHARS
    if type(context_window) is int and 1_000 <= context_window <= 2_000_000:
        min_new_chars = min(COMPACTION_MIN_NEW_CHARS,
                            max(COMPACTION_MIN_NEW_FLOOR_CHARS, int(context_window * COMPACTION_MIN_NEW_WINDOW_RATIO)))
    if _size(removable) < min_new_chars:
        return None
    return {"throughTurnCount": count, "throughTurnId": turns[count - 1]["id"],
            "sourceHash": _prefix_hash(session, count), "beforeChars": before}


def accept_compaction(session: dict, plan: dict, summary: dict) -> bool:
    """Accept a source-matching, useful summary atomically with the caller's job result."""
    if not _valid_summary(summary) or type(plan) is not dict:
        return False
    try:
        expected = plan_compaction(session)
        if expected is None or plan != expected:
            return False
        previous = _valid_memory(session)
        memory = {"schemaVersion": 1, **expected, "summary": deepcopy(summary),
                  "compactions": previous["compactions"] + 1 if previous else 1,
                  # A valid placeholder allows context_records to size the candidate.
                  "afterChars": 1}
        candidate = {**session, "contextMemory": memory}
        after = _size(context_records(candidate))
        if after * 10 > expected["beforeChars"] * 9:
            return False
        memory["afterChars"] = after
        session["contextMemory"] = memory
        return True
    except (KeyError, TypeError, ValueError):
        return False


def context_status(session: dict) -> dict | None:
    """Public counters only; callers must never expose cached summary contents."""
    memory = _valid_memory(session)
    if not memory:
        return None
    return {"compactions": memory["compactions"], "summarizedTurns": memory["throughTurnCount"],
            "beforeChars": memory["beforeChars"], "afterChars": memory["afterChars"]}
