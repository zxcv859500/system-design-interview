"""Interview use cases; HTTP routes only validate and serialize."""
from copy import deepcopy
import hashlib
from .requests import InterviewRequests, output_policy
from .ports import InterviewRepository, ModelSelector, PreferenceWriter, ProblemCatalog
from backend.modules.models.ports import ModelProvider
from backend.modules.interviews.domain import MAX_STORED_SESSIONS, create_session, mutate_session
from backend.modules.interviews.jobs import JobService, view
from backend.modules.models.domain import LEGACY_MODEL
from backend.modules.interviews.domain.validation import DomainError, js_stringify, utf16_len


def evaluation_fits(session, now, requests: InterviewRequests):
    future = deepcopy(session)
    revision = future["revisions"][-1]["id"]
    future.update(status="EVALUATING", frozenRevision=revision, job={"id": "size-check", "kind": "evaluation", "status": "queued", "createdAt": now, "leaseUntil": 0, "attempt": 0, "revision": revision, "phase": future["phase"]})
    try:
        if utf16_len(js_stringify(requests.build(future))) > 160_000:
            raise ValueError("Evaluation reserve")
    except Exception:
        raise DomainError(413, "면접 기록이 평가 가능한 크기를 초과했습니다. 설계 메모를 줄여 주세요.") from None


class InterviewService:
    def __init__(self, store: InterviewRepository, provider: ModelProvider, models: ModelSelector, auth: PreferenceWriter, clock, problems: ProblemCatalog, requests: InterviewRequests):
        self.store, self.provider, self.models, self.auth, self.clock = store, provider, models, auth, clock
        self.problems, self.requests = problems, requests
        self.jobs = JobService(store, provider, requests)

    async def list(self, user):
        await self.prune_history(user["id"])
        problems = {}
        return [self.present_history(session, problems) for session in self.store.list_session_summaries(user["id"])]

    async def prune_history(self, owner):
        for removed in self.store.prune_sessions(owner, MAX_STORED_SESSIONS):
            response_id = (removed.get("job") or {}).get("responseId")
            if response_id:
                await self.cleanup_response(response_id)

    def present(self, session):
        result = view(session)
        result["problem"] = self.problems.get_problem(session["problemId"], session["problemVersion"])
        return result

    def present_history(self, session, cache):
        key = (session["problemId"], session["problemVersion"])
        if key not in cache:
            cache[key] = self.problems.get_problem(*key)
        problem = cache[key]
        return {**session, "problem": {"title": problem["title"]} if problem else None}

    async def get(self, id, user):
        session = self.find(id, user)
        if session["status"] != "COMPLETED":
            await self.models.select(user, session.get("model") or LEGACY_MODEL)
        return await self.jobs.advance_job(session)

    async def poll(self, id, user):
        session = self.store.find_poll_session(id, user["id"])
        if session is None:
            raise DomainError(404, "면접 기록을 찾을 수 없습니다.")
        if session["status"] != "COMPLETED" and session.get("job") is not None:
            await self.models.select(user, session.get("model") or LEGACY_MODEL)
        return await self.jobs.advance_poll(session)

    async def stream(self, id, user):
        """Yield candidate-safe model deltas and the validated, persisted session."""
        session = self.find(id, user)
        if session["status"] != "COMPLETED" and session.get("job") is not None:
            await self.models.select(user, session.get("model") or LEGACY_MODEL)
        session = await self.jobs.advance_job(session)
        while session.get("job"):
            job = session["job"]
            if job["status"] == "failed":
                yield "session", self.present(session)
                return
            response_id = job.get("responseId")
            if not response_id:
                refreshed = self.store.find_session(id, user["id"])
                if refreshed is None:
                    raise DomainError(404, "면접 기록을 찾을 수 없습니다.")
                session = await self.jobs.advance_job(refreshed)
                if session.get("job") == job:
                    await asyncio.sleep(0.25)
                continue

            visible_text = not job.get("contextPlan") and job.get("reviewPhase") is None and job["kind"] != "evaluation"
            stream_response = getattr(self.provider, "stream_response", None)
            if stream_response is None:
                raise DomainError(503, "현재 연결된 모델은 실시간 응답을 지원하지 않습니다. 모델 제공자 업데이트를 확인해 주세요.")
            received_result = False
            async for item in stream_response(response_id, output_policy(session)):
                if item.get("type") == "snapshot" and visible_text:
                    yield "snapshot", {"text": item.get("text", "")}
                elif item.get("type") == "delta" and visible_text:
                    yield "delta", {"text": item.get("text", "")}
                elif item.get("type") == "result":
                    received_result = True
                    break

            if not received_result:
                raise DomainError(503, "모델 응답 스트림 연결이 끊겼습니다. 화면을 새로고침해 이어서 확인해 주세요.")
            state = self.store.find_poll_session(id, user["id"])
            if state is None:
                raise DomainError(404, "면접 기록을 찾을 수 없습니다.")
            await self.jobs.advance_poll(state)
            session = self.store.find_session(id, user["id"])
            if session is None:
                raise DomainError(404, "면접 기록을 찾을 수 없습니다.")
            if session.get("job") and session["job"].get("id") != job["id"]:
                session = await self.jobs.advance_job(session)
        yield "session", self.present(session)

    def find(self, id, user):
        session = self.store.find_session(id, user["id"])
        if session is None:
            raise DomainError(404, "면접 기록을 찾을 수 없습니다.")
        return session

    async def create(self, user, data):
        id = hashlib.sha256(f"{user['id']}:{data['requestId']}".encode()).hexdigest()[:32]
        existing = self.store.find_session(id, user["id"])
        if existing:
            chosen = existing.get("model") or LEGACY_MODEL
            if (existing["problemId"] != data["problemId"]
                    or existing.get("timeMode", "timed") != data.get("timeMode", "timed")
                    or "model" in data and any(data["model"][k] != chosen[k] for k in ("provider", "id"))):
                raise DomainError(409, "같은 요청 ID의 문제, 모델 또는 시간 모드를 변경할 수 없습니다.")
            return existing, False
        problem = self.problems.require_problem(data["problemId"])
        selection = await self.models.select(user, data.get("model"))
        session = create_session(id, user["id"], problem, self.clock(), model=selection, time_mode=data.get("timeMode", "timed"))
        inserted = self.store.insert_session(session)
        if inserted:
            await self.prune_history(user["id"])
        stored = self.store.find_session(id, user["id"])
        if stored is None:
            raise DomainError(429, "오늘의 면접 시작 한도 10회에 도달했습니다. UTC 자정에 초기화됩니다.")
        if (stored["problemId"] != data["problemId"]
                or stored.get("timeMode", "timed") != data.get("timeMode", "timed")
                or any((stored.get("model") or LEGACY_MODEL)[k] != selection[k] for k in ("provider", "id"))):
            raise DomainError(409, "같은 요청 ID의 문제, 모델 또는 시간 모드를 변경할 수 없습니다.")
        self.auth.set_preference(user["id"], {key: selection[key] for key in ("provider", "id")})
        return stored, inserted

    async def update(self, id, user, mutation):
        previous = self.find(id, user)
        if mutation["action"] in ("answer", "phase", "phase_review", "substep", "implemented_review", "finish", "retry"):
            await self.models.select(user, previous.get("model") or LEGACY_MODEL)
        timestamp = self.clock()
        next_session = mutate_session(previous, mutation, timestamp)
        if next_session["version"] != previous["version"]:
            evaluation_fits(next_session, timestamp, self.requests)
            if not self.store.compare_and_swap(previous, next_session):
                raise DomainError(409, "다른 요청이 먼저 저장되었습니다. 최신 기록을 불러와 주세요.")
        return await self.jobs.advance_job(next_session)

    async def remove(self, id, user):
        session = self.find(id, user)
        self.store.remove_session(id, user["id"])
        response_id = (session.get("job") or {}).get("responseId")
        if response_id:
            await self.cleanup_response(response_id)

    async def cleanup_response(self, response_id):
        for cleanup in (self.provider.cancel_response, self.provider.delete_response):
            try:
                await cleanup(response_id)
            except Exception:
                pass
