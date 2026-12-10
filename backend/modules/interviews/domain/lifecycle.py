"""Apply provider events to a session already claimed by the job coordinator."""
from __future__ import annotations

import time

from .session import queued_job
from .context import accept_compaction
from .report import validate_report
from .validation import js_stringify, js_trim, parse_json, utf16_len


def _now(now: int | float | None) -> int | float:
    return time.time_ns() // 1_000_000 if now is None else now


def _evaluation_job(session: dict, now: int | float) -> dict:
    revision = session["frozenRevision"] if session["frozenRevision"] is not None else session["revisions"][-1]["id"]
    return queued_job("evaluation", now, revision, session["phase"])


def fail(session: dict, error: str, now: int | float | None = None) -> None:
    job = session["job"]
    if job is None:
        return
    timestamp = _now(now)
    if job["kind"] == "interview" and session["status"] == "FINISHING":
        session["status"] = "EVALUATING"
        session.pop("contextMemory", None)
        session["job"] = _evaluation_job(session, timestamp)
        return
    job.update(status="failed", error=error, leaseUntil=0)
    if job["kind"] == "evaluation":
        session["status"] = "EVALUATION_FAILED"
        session.pop("contextMemory", None)
    else:
        session["activeSince"] = timestamp


def consume(session: dict, result: dict, now: int | float | None = None) -> None:
    job = session["job"]
    if job is None:
        return
    timestamp = _now(now)
    if result["status"] in ("queued", "in_progress"):
        job.update(responseId=result["id"], status="running", leaseUntil=0,
                   partial="" if job.get("contextPlan") or job.get("reviewPhase") is not None else result["text"])
        return
    session["usage"]["inputTokens"] += result["usage"]["inputTokens"]
    session["usage"]["outputTokens"] += result["usage"]["outputTokens"]
    if result["status"] != "completed":
        fail(session, result.get("error") or "AI 응답을 완료하지 못했습니다. 저장된 답변으로 다시 시도할 수 있습니다.", timestamp)
        return
    if job["kind"] == "evaluation":
        try:
            session["report"] = validate_report(parse_json(result["text"]), session)
            session["status"] = "COMPLETED"
            session.pop("contextMemory", None)
            session["job"] = None
        except Exception:
            fail(session, "평가 근거 검증에 실패했습니다. 같은 면접 기록으로 평가를 다시 시도해 주세요.", timestamp)
    else:
        message = result["text"]
        if job.get("reviewPhase") is not None:
            try:
                envelope = parse_json(message)
                expected_fields = {"feedback", "summary"} if job.get("contextPlan") else {"feedback"}
                if (not isinstance(envelope, dict) or set(envelope) != expected_fields
                        or type(job["reviewPhase"]) is not int or job["reviewPhase"] != job["phase"]):
                    raise ValueError("Invalid phase review envelope")
                feedback = envelope["feedback"]
                if not isinstance(feedback, str) or not js_trim(feedback) or utf16_len(js_stringify(feedback)) > 8_000:
                    raise ValueError("Invalid phase feedback")
            except (KeyError, TypeError, ValueError):
                fail(session, "단계 피드백 응답 형식을 확인하지 못했습니다. 기록은 보관되어 있으니 다시 시도해 주세요.", timestamp)
                return
            if job.get("contextPlan"):
                accept_compaction(session, job["contextPlan"], envelope["summary"])
            completed_at = result.get("completedAt")
            completed_at = timestamp if completed_at is None else completed_at
            session["turns"].append({"id": job["id"], "role": "assistant", "kind": "phase_feedback",
                                     "text": feedback, "at": completed_at, "revision": job["revision"],
                                     "phase": job["phase"]})
            session["job"] = None
            if session["status"] == "FINISHING":
                session["status"] = "EVALUATING"
                session.pop("contextMemory", None)
                session["job"] = _evaluation_job(session, timestamp)
            else:
                session["activeSince"] = min(timestamp, completed_at)
            return
        if job.get("contextPlan"):
            try:
                envelope = parse_json(message)
                if not isinstance(envelope, dict) or set(envelope) != {"message", "summary"}:
                    raise ValueError("Invalid memory envelope")
                message = envelope["message"]
                if not isinstance(message, str) or not js_trim(message) or utf16_len(js_stringify(message)) > 12_000:
                    raise ValueError("Invalid interview message")
            except (TypeError, ValueError):
                fail(session, "대화 요약 응답 형식을 확인하지 못했습니다. 원문은 보존되어 있으니 다시 시도해 주세요.", timestamp)
                return
            # A valid question can still be used if its optional summary is invalid
            # or fails to reduce context. Original records remain the fallback.
            accept_compaction(session, job["contextPlan"], envelope["summary"])
        if not js_trim(message):
            fail(session, "AI가 빈 응답을 반환했습니다. 다시 시도해 주세요.", timestamp)
            return
        completed_at = result.get("completedAt")
        completed_at = timestamp if completed_at is None else completed_at
        session["turns"].append({"id": job["id"], "role": "assistant", "text": message, "at": completed_at, "revision": job["revision"], "phase": job["phase"]})
        session["job"] = None
        if session["status"] == "FINISHING":
            session["status"] = "EVALUATING"
            session.pop("contextMemory", None)
            session["job"] = _evaluation_job(session, timestamp)
        else:
            session["activeSince"] = min(timestamp, completed_at)
