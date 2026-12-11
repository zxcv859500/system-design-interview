"""CAS-guarded AI lifecycle; a claimed request is never automatically submitted twice."""

import copy
import time

from backend.core.errors import ProviderError
from backend.modules.interviews.domain.context import context_status, plan_compaction
from backend.modules.interviews.domain import DomainError
from backend.modules.interviews.domain.lifecycle import consume, fail
from backend.modules.models.ports import ModelProvider
from .ports import InterviewRepository
from .requests import InterviewRequests, output_policy


def now_ms() -> int:
    return int(time.time() * 1000)


def view(session: dict) -> dict:
    result = copy.deepcopy(session)
    result.pop("owner", None)
    result.pop("operations", None)
    result.pop("contextMemory", None)
    stats = context_status(session)
    if stats:
        result["context"] = stats
    if result.get("job"):
        result["job"].pop("responseId", None)
        result["job"].pop("leaseUntil", None)
        if result["job"].pop("contextPlan", None):
            result["job"]["compacting"] = True
            # Never stream an unfinished JSON envelope or the internal memory.
            result["job"]["partial"] = ""
        if result["job"].get("reviewPhase") is not None:
            # Feedback is rendered only after the complete structured response validates.
            result["job"]["partial"] = ""
    result["serverNow"] = now_ms()
    return result


def poll_view(session: dict, *, partial: str | None = None) -> dict:
    job = session.get("job")
    if job:
        job_view = dict(job)
        job_view.pop("responseId", None)
        job_view.pop("leaseUntil", None)
        if partial is not None:
            job_view["partial"] = partial
        if job_view.pop("contextPlan", None):
            job_view["compacting"] = True
            job_view["partial"] = ""
        if job_view.get("reviewPhase") is not None:
            job_view["partial"] = ""
    else:
        job_view = None
    return {
        "id": session["id"], "version": session["version"], "updatedAt": session["updatedAt"],
        "status": session["status"], "phase": session["phase"], "elapsedMs": session["elapsedMs"],
        "activeSince": session["activeSince"], "job": job_view, "serverNow": now_ms(),
    }


def _safe_error(error: Exception, fallback: str) -> str:
    return str(error) if isinstance(error, ProviderError) else fallback


class JobService:
    def __init__(self, store: InterviewRepository, provider: ModelProvider, requests: InterviewRequests):
        self.store = store
        self.provider = provider
        self.requests = requests

    async def _cleanup_response(self, response_id: str) -> None:
        try:
            await self.provider.cancel_response(response_id)
        except Exception:
            pass
        try:
            await self.provider.delete_response(response_id)
        except Exception:
            pass

    def _update_job(self, session_id: str, owner: str, job_id: str, change):
        for _ in range(6):
            previous = self.store.find_session(session_id, owner)
            if not previous or (previous.get("job") or {}).get("id") != job_id:
                return previous
            if previous["job"]["status"] == "failed":
                return previous
            next_session = copy.deepcopy(previous)
            change(next_session)
            next_session["version"] += 1
            next_session["updatedAt"] = now_ms()
            if self.store.compare_and_swap(previous, next_session):
                return next_session
        return self.store.find_session(session_id, owner)

    async def advance_poll(self, state: dict) -> dict:
        job = state.get("job")
        if not job or job["status"] == "failed":
            return poll_view(state)

        session_id, owner, job_id = state["id"], state["owner"], job["id"]
        if job["status"] == "queued" or (
            job["status"] == "running" and not job.get("responseId")
            and job.get("leaseUntil", 0) <= now_ms()
        ):
            session = self.store.find_session(session_id, owner)
            if not session:
                raise DomainError(404, "삭제된 면접입니다.")
            return poll_view(await self.advance_job(session))
        if job["status"] == "running" and not job.get("responseId"):
            return poll_view(state)

        response_id = job.get("responseId")
        if not response_id:
            session = self.store.find_session(session_id, owner)
            if not session:
                raise DomainError(404, "삭제된 면접입니다.")
            return poll_view(await self.advance_job(session))

        try:
            result = await self.provider.retrieve_response(response_id, output_policy({"job": job}))
        except Exception as error:
            if now_ms() - job["createdAt"] > 10 * 60_000:
                return await self._fail_poll(state, _safe_error(error, "AI 결과 조회에 실패했습니다."))
            return poll_view(state)

        pending = result["status"] in ("queued", "in_progress")
        if pending:
            if now_ms() - job["createdAt"] > 10 * 60_000:
                return await self._fail_poll(state, "AI 처리 제한 시간 10분을 초과했습니다. 다시 시도해 주세요.")
            partial = "" if job.get("contextPlan") or job.get("reviewPhase") is not None else result.get("text", "")
            return poll_view(state, partial=partial)

        session = self.store.find_session(session_id, owner)
        if not session:
            await self._cleanup_response(response_id)
            raise DomainError(404, "삭제된 면접입니다.")
        current_job = session.get("job") or {}
        if current_job.get("id") != job_id or current_job.get("responseId") != response_id:
            await self._cleanup_response(response_id)
            current = self.store.find_poll_session(session_id, owner)
            if not current:
                raise DomainError(404, "삭제된 면접입니다.")
            return poll_view(current)

        updated = copy.deepcopy(session)
        consume(updated, result, now_ms())
        updated["version"] += 1
        updated["updatedAt"] = now_ms()
        if not self.store.compare_and_swap(session, updated):
            current = self.store.find_poll_session(session_id, owner)
            if not current:
                await self._cleanup_response(response_id)
                raise DomainError(404, "삭제된 면접입니다.")
            return poll_view(current)

        current_job = updated.get("job") or {}
        if current_job.get("id") != job_id or current_job.get("status") == "failed":
            try:
                await self.provider.delete_response(response_id)
            except Exception:
                pass
        return poll_view(updated)

    async def _fail_poll(self, state: dict, error: str) -> dict:
        job = state["job"]
        updated = self._update_job(
            state["id"], state["owner"], job["id"], lambda session: fail(session, error, now_ms())
        )
        current_job = (updated or {}).get("job") or {}
        if current_job.get("id") != job["id"] or current_job.get("status") == "failed":
            await self._cleanup_response(job["responseId"])
        if not updated:
            raise DomainError(404, "삭제된 면접입니다.")
        return poll_view(updated)

    async def advance_job(self, session: dict) -> dict:
        job = session.get("job")
        if not job or job["status"] == "failed":
            return session
        session_id, owner, job_id = session["id"], session["owner"], job["id"]
        if job["status"] == "running" and not job.get("responseId"):
            if job["leaseUntil"] > now_ms():
                return session
            return self._update_job(session_id, owner, job_id, lambda s: fail(
                s, "요청 접수 결과를 확인하지 못했습니다. 다시 시도하면 연결한 계정의 사용량이 추가로 차감될 수 있습니다.", now_ms())) or session
        if job.get("responseId"):
            try:
                result = await self.provider.retrieve_response(job["responseId"], output_policy(session))
                pending = result["status"] in ("queued", "in_progress")
                if pending and now_ms() - job["createdAt"] > 10 * 60_000:
                    updated = self._update_job(session_id, owner, job_id, lambda s: fail(s, "AI 처리 제한 시간 10분을 초과했습니다. 다시 시도해 주세요.", now_ms()))
                    current_job = (updated or {}).get("job") or {}
                    if current_job.get("id") != job_id or current_job.get("status") == "failed":
                        await self._cleanup_response(job["responseId"])
                    return updated or session
                if pending and ("" if job.get("contextPlan") or job.get("reviewPhase") is not None else result["text"]) == job.get("partial"):
                    return session
                updated = self._update_job(session_id, owner, job_id, lambda s: consume(s, result, now_ms()))
                if not updated:
                    await self._cleanup_response(result["id"])
                    raise DomainError(404, "삭제된 면접입니다.")
                current_job = updated.get("job") or {}
                if not pending and (current_job.get("id") != job_id or current_job.get("status") == "failed"):
                    try:
                        await self.provider.delete_response(result["id"])
                    except Exception:
                        pass
                return updated
            except DomainError:
                raise
            except Exception as error:
                # A failed GET can be tried again by polling, until the existing deadline.
                if now_ms() - job["createdAt"] > 10 * 60_000:
                    updated = self._update_job(session_id, owner, job_id, lambda s: fail(s, _safe_error(error, "AI 결과 조회에 실패했습니다."), now_ms()))
                    current_job = (updated or {}).get("job") or {}
                    if current_job.get("id") != job_id or current_job.get("status") == "failed":
                        await self._cleanup_response(job["responseId"])
                    return updated or session
                return session
        claimed = copy.deepcopy(session)
        compaction = plan_compaction(claimed)
        if compaction:
            claimed["job"]["contextPlan"] = compaction
        claimed["version"] += 1
        claimed["updatedAt"] = now_ms()
        claimed["job"].update(status="running", leaseUntil=now_ms() + 30_000)
        claimed["job"]["attempt"] += 1
        claimed["usage"]["calls"] += 1
        if not self.store.compare_and_swap(session, claimed):
            return self.store.find_session(session_id, owner) or session
        try:
            result = await self.provider.submit_response(self.requests.generation(claimed))
            updated = self._update_job(session_id, owner, job_id, lambda s: consume(s, result, now_ms()))
            current_job = (updated or {}).get("job") or {}
            if not updated or current_job.get("id") != job_id or current_job.get("status") == "failed":
                await self._cleanup_response(result["id"])
            if not updated:
                raise DomainError(404, "삭제된 면접입니다.")
            return updated
        except DomainError:
            raise
        except Exception as error:
            updated = self._update_job(session_id, owner, job_id, lambda s: fail(s, _safe_error(error, "AI 요청에 실패했습니다."), now_ms()))
            if not updated:
                raise DomainError(404, "삭제된 면접입니다.") from None
            return updated
