"""Pure session mutations; persisted JSON keeps the existing camelCase contract."""
from __future__ import annotations

from copy import deepcopy
from hashlib import sha256
import math
from uuid import uuid4

from .validation import DomainError, js_stringify, validate_mutation

V5_PHASES = ["요구사항", "규모 추정", "아키텍처", "심화 설계", "마무리"]
PHASES = ["요구사항", "규모 추정", "Core Entities", "API Design", "아키텍처", "심화 설계", "마무리"]
CRITERIA = ["requirements", "capacity", "architecture", "data_consistency", "reliability", "tradeoffs"]
WEIGHTS = {"requirements": 15, "capacity": 10, "architecture": 25, "data_consistency": 20, "reliability": 20, "tradeoffs": 10}
LEGACY_PROMPT_VERSION = "interview-ko-v1"
PREVIOUS_PROMPT_VERSION = "interview-ko-v2"
V3_PROMPT_VERSION = "interview-ko-v3"
V4_PROMPT_VERSION = "interview-ko-v4"
V5_PROMPT_VERSION = "interview-ko-v5"
PROMPT_VERSION = "interview-ko-v6"
MAX_DURATION_MS = 60 * 60 * 1_000
MAX_ANSWERS = 30
MAX_REVISIONS = 100
MAX_STORED_SESSIONS = 30
MAX_MODEL_CALLS = 42
EVALUATION_CALL_RESERVE = 3
MAX_MUTATIONS = 500


def phases_for_prompt(prompt_version: str | None) -> list[str]:
    return PHASES if prompt_version == PROMPT_VERSION else V5_PHASES


def iterative_phase_indices(prompt_version: str | None) -> tuple[int, ...]:
    if prompt_version == PROMPT_VERSION:
        return (4, 5)
    if prompt_version == V5_PROMPT_VERSION:
        return (2, 3)
    return ()


def empty_workspace() -> dict:
    return {"notes": "", "api": "", "data": "", "nodes": [], "edges": []}


def elapsed_at(session: dict, now: int | float) -> int | float:
    running = 0 if session["activeSince"] is None else max(0, now - session["activeSince"])
    elapsed = session["elapsedMs"] + running
    return elapsed if session.get("timeMode", "timed") == "unlimited" else min(MAX_DURATION_MS, elapsed)


def _valid_time(now) -> bool:
    return type(now) in (int, float) and math.isfinite(now)


def create_session(id: str, owner: str, problem: dict, now: int | float, *, model: dict | None = None, time_mode: str = "timed") -> dict:
    if problem is None:
        raise DomainError(404, "문제를 찾을 수 없습니다.")
    if not id or not owner or not _valid_time(now) or time_mode not in ("timed", "unlimited"):
        raise DomainError(400, "유효한 세션 정보가 필요합니다.")
    return {
        **({"model": deepcopy(model)} if model else {}), "timeMode": time_mode,
        "id": id, "owner": owner, "problemId": problem["id"], "problemVersion": problem["version"], "promptVersion": PROMPT_VERSION,
        "version": 0, "createdAt": now, "updatedAt": now, "status": "ACTIVE", "phase": 0, "elapsedMs": 0, "activeSince": now,
        "revisions": [{"id": 0, "at": now, "document": empty_workspace()}],
        "turns": [{"id": str(uuid4()), "role": "assistant", "at": now, "revision": 0, "phase": 0,
            "text": f"안녕하세요. 한국어 시스템 설계 모의 면접을 시작하겠습니다.\n\n{problem['prompt']}\n\n먼저 요구사항을 확인하겠습니다. 질문으로 조건을 좁힌 뒤, 설계 캔버스의 텍스트 도구(T)로 기능 요구사항과 우선순위, 비기능 목표, 미정 조건을 직접 정리해 주세요."}],
        "job": None, "report": None, "frozenRevision": None, "operations": {},
        "usage": {"inputTokens": 0, "outputTokens": 0, "calls": 0},
    }


def canonical(value) -> str:
    return js_stringify(value, sort_keys=True)


def payload_hash(value) -> str:
    return sha256(canonical(value).encode("utf-8")).hexdigest()


def queued_job(kind: str, now: int | float, revision: int, phase: int) -> dict:
    return {"id": str(uuid4()), "kind": kind, "status": "queued", "revision": revision, "phase": phase, "createdAt": now, "leaseUntil": 0, "attempt": 0}


def _save_document(session: dict, document: dict | None, now: int | float) -> None:
    if document is None or canonical(document) == canonical(session["revisions"][-1]["document"]):
        return
    if len(session["revisions"]) >= MAX_REVISIONS:
        raise DomainError(409, "설계 저장 한도에 도달했습니다. 마지막으로 저장된 설계로 면접을 종료해 주세요.")
    session["revisions"].append({"id": session["revisions"][-1]["id"] + 1, "at": now, "document": deepcopy(document)})


def _require_call_budget(session: dict, kind: str) -> None:
    limit = MAX_MODEL_CALLS - EVALUATION_CALL_RESERVE if kind == "interview" else MAX_MODEL_CALLS
    if session["usage"]["calls"] >= limit:
        raise DomainError(429, "면접 AI 호출 한도에 도달했습니다. 면접을 종료하고 평가를 받아 주세요." if kind == "interview" else "이 면접의 AI 호출 한도에 도달했습니다.")


def mutate_session(session: dict, mutation: dict, now: int | float) -> dict:
    value = validate_mutation(mutation)
    if not _valid_time(now):
        raise DomainError(400, "유효하지 않은 요청 시각입니다.")
    digest = payload_hash(value)
    previous = session["operations"].get(value["requestId"])
    if previous:
        if previous["hash"] != digest:
            raise DomainError(409, "같은 요청 ID에 다른 내용을 사용할 수 없습니다.")
        return deepcopy(session)
    if value["version"] != session["version"]:
        raise DomainError(409, "다른 변경이 먼저 저장되었습니다. 최신 상태를 불러와 주세요.")
    if session["status"] in ("COMPLETED", "FINISHING", "EVALUATING"):
        raise DomainError(409, "종료된 면접은 변경할 수 없습니다.")
    action = value["action"]
    prompt_version = session.get("promptVersion")
    if action in ("substep", "implemented_review") and session["phase"] not in iterative_phase_indices(prompt_version):
        raise DomainError(409, "기능 또는 비기능 요구사항별 진행은 HLD와 Deep Dive 단계에서만 사용할 수 있습니다.")
    if session["status"] == "EVALUATION_FAILED" and action != "retry":
        raise DomainError(409, "평가 재시도만 가능합니다. 면접 기록은 이미 확정되었습니다.")
    operation_count = len(session["operations"])
    completing = action == "finish" or action == "retry" and session["status"] == "EVALUATION_FAILED"
    if operation_count >= MAX_MUTATIONS or not completing and operation_count >= MAX_MUTATIONS - EVALUATION_CALL_RESERVE:
        raise DomainError(429, "이 면접의 변경 요청 한도에 도달했습니다. 면접을 종료해 주세요.")
    elapsed = elapsed_at(session, now)
    time_limited = session.get("timeMode", "timed") != "unlimited"
    if time_limited and elapsed >= MAX_DURATION_MS and action not in ("finish", "retry", "phase_review", "implemented_review"):
        raise DomainError(409, "60분의 면접 시간이 끝났습니다. 면접을 종료해 주세요.")
    next_session = deepcopy(session)
    next_session["elapsedMs"] = elapsed
    next_session["activeSince"] = None if session["activeSince"] is None else max(now, session["activeSince"])
    next_session["updatedAt"] = max(now, session["updatedAt"])
    if action == "retry":
        job = next_session["job"]
        if not job or job["status"] != "failed":
            raise DomainError(409, "재시도할 실패 작업이 없습니다.")
        if job["kind"] == "interview" and next_session["status"] != "ACTIVE":
            raise DomainError(409, "면접 질문을 재시도할 수 없습니다.")
        if time_limited and job["kind"] == "interview" and elapsed >= MAX_DURATION_MS and job.get("reviewPhase") is None:
            raise DomainError(409, "면접 시간이 끝났습니다. 종료 후 평가해 주세요.")
        if job["kind"] == "evaluation" and (next_session["status"] != "EVALUATION_FAILED" or next_session["frozenRevision"] is None):
            raise DomainError(409, "평가 기록이 확정되지 않았습니다.")
        _require_call_budget(next_session, job["kind"])
        if job["kind"] == "evaluation":
            next_session.pop("contextMemory", None)
        next_session["job"] = queued_job(job["kind"], now, job["revision"], job["phase"])
        if job.get("reviewPhase") is not None:
            next_session["job"]["reviewPhase"] = job["reviewPhase"]
        if job.get("advanceSubstep") is True:
            next_session["job"]["advanceSubstep"] = True
        if job.get("reviewExisting") is True:
            next_session["job"]["reviewExisting"] = True
        next_session["status"] = "EVALUATING" if job["kind"] == "evaluation" else "ACTIVE"
        next_session["activeSince"] = None
    else:
        if next_session["status"] != "ACTIVE":
            raise DomainError(409, "진행 중인 면접이 아닙니다.")
        if action in ("answer", "phase", "phase_review", "substep", "implemented_review") and next_session["job"] is not None:
            raise DomainError(409, "AI 작업이 진행 중이거나 재시도가 필요합니다.")
        if action == "answer":
            if sum(turn["role"] == "user" for turn in next_session["turns"]) >= MAX_ANSWERS:
                raise DomainError(409, "답변 30개를 모두 사용했습니다. 면접을 종료해 주세요.")
            _require_call_budget(next_session, "interview")
        if action == "phase" and next_session["phase"] >= len(phases_for_prompt(prompt_version)) - 1:
            raise DomainError(409, "이미 마지막 면접 단계입니다.")
        if action in ("phase", "phase_review", "substep", "implemented_review"):
            _require_call_budget(next_session, "interview")
        _save_document(next_session, value.get("document"), now)
        revision = next_session["revisions"][-1]["id"]
        if action == "answer":
            next_session["turns"].append({"id": str(uuid4()), "role": "user", "text": value["text"], "at": now, "revision": revision, "phase": next_session["phase"]})
            next_session["job"] = queued_job("interview", now, revision, next_session["phase"])
            next_session["activeSince"] = None
        elif action == "phase":
            next_session["phase"] += 1
            next_session["job"] = queued_job("interview", now, revision, next_session["phase"])
            next_session["activeSince"] = None
        elif action == "phase_review":
            next_session["job"] = queued_job("interview", now, revision, next_session["phase"])
            next_session["job"]["reviewPhase"] = next_session["phase"]
            next_session["activeSince"] = None
        elif action == "implemented_review":
            next_session["job"] = queued_job("interview", now, revision, next_session["phase"])
            next_session["job"]["reviewPhase"] = next_session["phase"]
            next_session["job"]["reviewExisting"] = True
            next_session["activeSince"] = None
        elif action == "substep":
            next_session["job"] = queued_job("interview", now, revision, next_session["phase"])
            next_session["job"]["advanceSubstep"] = True
            next_session["activeSince"] = None
        elif action == "finish":
            next_session["frozenRevision"] = revision
            next_session["activeSince"] = None
            job = next_session["job"]
            if job and job["kind"] == "interview" and job["status"] != "failed":
                next_session["status"] = "FINISHING"
            else:
                _require_call_budget(next_session, "evaluation")
                next_session["status"] = "EVALUATING"
                next_session.pop("contextMemory", None)
                next_session["job"] = queued_job("evaluation", now, revision, next_session["phase"])
    next_session["version"] += 1
    next_session["operations"][value["requestId"]] = {"hash": digest}
    return next_session
