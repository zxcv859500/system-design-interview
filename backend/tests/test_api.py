from copy import deepcopy
import hashlib
import hmac
import json
from pathlib import Path
import tempfile
import time
import unittest
from unittest.mock import patch
from uuid import uuid4

from fastapi.testclient import TestClient

from backend.main import create_app
from backend.modules.interviews.repository import Store


SECRET = "fixture-backend-secret-not-a-real-credential"


class FakeProvider:
    def __init__(self):
        self.submissions = []
        self.retrievals = []
        self.cancelled = []
        self.deleted = []
        self.next_result = None

    async def catalog(self):
        return [{"id": "chatgpt", "name": "ChatGPT", "connected": True, "models": [{"id": "gpt-6-astra", "name": "GPT-6 Astra"}]}]

    async def ensure_model(self, selection):
        return {**selection, "name": selection["id"]}

    async def submit_response(self, session):
        self.submissions.append(deepcopy(session))
        return {"id": f"resp_fixture_{len(self.submissions)}", "status": "queued", "text": "", "completedAt": None, "usage": {"inputTokens": 0, "outputTokens": 0}}

    async def retrieve_response(self, response_id, kind):
        self.retrievals.append((response_id, kind))
        return self.next_result or {"id": response_id, "status": "in_progress", "text": "질문 작성 중", "completedAt": None, "usage": {"inputTokens": 0, "outputTokens": 0}}

    async def stream_response(self, response_id, output_limit):
        yield {"type": "snapshot", "text": ""}
        yield {"type": "delta", "text": "질문을 "}
        yield {"type": "delta", "text": "만들었습니다."}
        self.next_result = self.next_result or {"id": response_id, "status": "completed", "text": "질문을 만들었습니다.",
                                                "completedAt": 1000, "usage": {"inputTokens": 10, "outputTokens": 20}}
        yield {"type": "result", "result": self.next_result}

    async def cancel_response(self, response_id):
        self.cancelled.append(response_id)

    async def delete_response(self, response_id):
        self.deleted.append(response_id)


class ApiTests(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory()
        self.addCleanup(self.temporary.cleanup)
        self.path = Path(self.temporary.name) / "interviews.sqlite3"
        self.store = Store(self.path)
        self.provider = FakeProvider()
        self.now = time.time_ns() // 1_000_000
        self.enterContext(patch("backend.modules.interviews.jobs.now_ms", return_value=self.now))
        self.app = create_app(store=self.store, provider=self.provider, secret=SECRET, clock=lambda: self.now)
        self.client = self.enterContext(TestClient(self.app, client=("127.0.0.1", 54321)))
        setup = self.call("POST", "/api/auth/setup", headers={"X-Seolgye-Admin": "1"}, json={"username": "owner", "password": "test-password-123"})
        self.assertEqual(setup.status_code, 200)
        self.owner = setup.json()["user"]["id"]

    def call(self, method, path, **kwargs):
        headers = {"X-Seolgye-Backend-Secret": SECRET, **kwargs.pop("headers", {})}
        return self.client.request(method, path, headers=headers, **kwargs)

    def create(self, request_id=None, problem="simple-url-shortener"):
        request_id = request_id or str(uuid4())
        reply = self.call("POST", "/api/interviews", json={"problemId": problem, "requestId": request_id})
        return reply, request_id

    def test_every_endpoint_including_docs_requires_loopback_and_the_process_secret(self):
        for path in ["/health", "/docs", "/openapi.json", "/api/problems", "/api/interviews"]:
            self.assertEqual(self.client.get(path).status_code, 401, path)
            self.assertEqual(self.call("GET", path, headers={"X-Seolgye-Backend-Secret": "wrong"}).status_code, 401, path)
            self.assertEqual(self.call("GET", path).status_code, 200, path)
        with TestClient(self.app, client=("192.168.1.100", 54321)) as remote:
            self.assertEqual(remote.get("/health", headers={"X-Seolgye-Backend-Secret": SECRET}).status_code, 401)
        duplicated = self.client.get("/health", headers=[("x-seolgye-backend-secret", SECRET), ("x-seolgye-backend-secret", SECRET)])
        self.assertEqual(duplicated.status_code, 401)
        self.assertEqual(self.call("GET", "/health").json(), {"ok": True})

    def test_public_problems_and_openapi_keep_the_existing_shapes_and_usable_post_bodies(self):
        problems = self.call("GET", "/api/problems").json()
        self.assertEqual(len(problems["problems"]), 15)
        self.assertNotIn("clarifications", json.dumps(problems))
        schema = self.call("GET", "/openapi.json").json()
        for path in ["/api/interviews", "/api/interviews/{id}"]:
            body = schema["paths"][path]["post"]["requestBody"]["content"]["application/json"]
            self.assertTrue("example" in body or "examples" in body)

    def test_health_challenge_proves_process_identity_without_receiving_the_secret(self):
        challenge = "a1" * 32
        reply = self.client.get("/health", headers={"x-seolgye-health-challenge": challenge})
        self.assertEqual(reply.status_code, 200)
        self.assertEqual(reply.json(), {"proof": hmac.new(SECRET.encode(), challenge.encode("ascii"), hashlib.sha256).hexdigest()})
        self.assertEqual(reply.headers["cache-control"], "no-store")
        other = self.client.get("/health", headers={"x-seolgye-health-challenge": "B2" * 32})
        self.assertNotEqual(other.json()["proof"], reply.json()["proof"])
        self.assertNotIn(SECRET, reply.text)
        self.assertEqual(self.call("GET", "/health", headers={"x-seolgye-health-challenge": challenge}).json(), {"ok": True})

    def test_health_proof_is_limited_to_one_valid_challenge_on_loopback_get_health(self):
        header = "x-seolgye-health-challenge"
        for challenge in ["", "a" * 63, "a" * 65, "g" * 64, " " + "a" * 63]:
            self.assertEqual(self.client.get("/health", headers={header: challenge}).status_code, 401)
        challenge = "a1" * 32
        self.assertEqual(self.client.get("/health", headers=[(header, challenge), (header, challenge)]).status_code, 401)
        self.assertEqual(self.client.get("/health", headers={header: challenge, "x-seolgye-backend-secret": ""}).status_code, 401)
        self.assertEqual(self.client.post("/health", headers={header: challenge}).status_code, 401)
        for path in ["/health/", "/docs", "/openapi.json", "/api/problems"]:
            self.assertEqual(self.client.get(path, headers={header: challenge}, follow_redirects=False).status_code, 401, path)
        with TestClient(self.app, client=("192.168.1.100", 54321)) as remote:
            self.assertEqual(remote.get("/health", headers={header: challenge}).status_code, 401)

    def test_creation_is_idempotent_and_never_uses_a_spoofed_owner(self):
        request_id = str(uuid4())
        reply = self.call("POST", "/api/interviews", headers={"oai-authenticated-user-id": "attacker"}, json={"problemId": "simple-url-shortener", "requestId": request_id})
        self.assertEqual(reply.status_code, 201)
        session = reply.json()
        expected = hashlib.sha256(f"{self.owner}:{request_id}".encode()).hexdigest()[:32]
        self.assertEqual(session["id"], expected)
        self.assertNotIn("owner", session)
        self.assertNotIn("operations", session)
        self.assertEqual(self.store.find_session(expected, self.owner)["owner"], self.owner)
        self.assertIsNone(self.store.find_session(expected, "attacker"))
        replay, _ = self.create(request_id)
        self.assertEqual(replay.status_code, 200)
        self.assertEqual(replay.json()["id"], expected)
        conflict, _ = self.create(request_id, "payment-system")
        self.assertEqual(conflict.status_code, 409)
        self.assertEqual(len(self.call("GET", "/api/interviews").json()["sessions"]), 1)
        self.assertEqual(self.provider.submissions, [])

    def test_daily_quota_survives_deletion_and_replaying_an_existing_request(self):
        first, request_id = self.create()
        for _ in range(9):
            self.assertEqual(self.create()[0].status_code, 201)
        self.assertEqual(self.create()[0].status_code, 429)
        self.assertEqual(self.create(request_id)[0].status_code, 200)
        self.assertEqual(self.call("DELETE", f"/api/interviews/{first.json()['id']}").status_code, 200)
        self.assertEqual(self.create()[0].status_code, 429)

    def test_json_validation_and_input_limit_return_safe_existing_error_shapes(self):
        cases = [
            ({"content": "{}", "headers": {"Content-Type": "text/plain"}}, 415),
            ({"content": "{", "headers": {"Content-Type": "application/json"}}, 400),
            ({"content": b"x" * 200_001, "headers": {"Content-Type": "application/json"}}, 413),
            ({"content": '{"invalid":NaN}', "headers": {"Content-Type": "application/json"}}, 400),
            ({"json": {"problemId": "simple-url-shortener", "requestId": "invalid"}}, 400),
            ({"json": {"problemId": "unknown", "requestId": str(uuid4())}}, 400),
        ]
        for args, expected in cases:
            result = self.call("POST", "/api/interviews", **args)
            self.assertEqual(result.status_code, expected)
            self.assertEqual(list(result.json()), ["error"])
        self.assertEqual(self.provider.submissions, [])

    def test_saved_document_roundtrips_lone_surrogates_and_duplicate_mutations(self):
        created, _ = self.create()
        id = created.json()["id"]
        document = deepcopy(self.store.find_session(id, self.owner)["revisions"][-1]["document"])
        document["notes"] = "한글 🙂 \ud800"
        mutation = {"action": "save", "version": 0, "requestId": str(uuid4()), "document": document}
        arguments = {"content": json.dumps(mutation), "headers": {"Content-Type": "application/json"}}
        saved = self.call("POST", f"/api/interviews/{id}", **arguments)
        self.assertEqual(saved.status_code, 200)
        self.assertEqual(saved.json()["revisions"][-1]["document"]["notes"], document["notes"])
        replay = self.call("POST", f"/api/interviews/{id}", **arguments)
        self.assertEqual(replay.status_code, 200)
        self.assertEqual(replay.json()["version"], saved.json()["version"])
        mutation["document"]["notes"] = "different"
        self.assertEqual(self.call("POST", f"/api/interviews/{id}", json=mutation).status_code, 409)
        self.assertEqual(self.provider.submissions, [])

    def test_answer_poll_finish_and_delete_use_the_provider_contract_and_hide_internal_ids(self):
        created, _ = self.create()
        id = created.json()["id"]
        answer = {"action": "answer", "version": 0, "requestId": str(uuid4()), "text": "읽기 비율과 일일 요청 수를 확인하겠습니다."}
        submitted = self.call("POST", f"/api/interviews/{id}", json=answer)
        self.assertEqual(submitted.status_code, 200)
        self.assertEqual(len(self.provider.submissions), 1)
        self.assertEqual(submitted.json()["job"]["status"], "running")
        self.assertNotIn("responseId", submitted.json()["job"])
        self.assertNotIn("leaseUntil", submitted.json()["job"])
        with patch.object(self.store, "find_session", wraps=self.store.find_session) as full_session_read:
            poll = self.call("GET", f"/api/interviews/{id}/poll").json()
            full_session_read.assert_not_called()
        self.assertEqual(poll["id"], id)
        self.assertEqual(poll["job"]["status"], "running")
        self.assertEqual(poll["job"]["partial"], "질문 작성 중")
        self.assertNotIn("turns", poll)
        self.assertNotIn("revisions", poll)
        self.assertNotIn("responseId", poll["job"])
        self.assertNotIn("leaseUntil", poll["job"])
        self.assertEqual(self.store.find_session(id, self.owner)["job"]["partial"], "")
        self.assertEqual(self.call("POST", f"/api/interviews/{id}", json=answer).status_code, 200)
        self.assertEqual(len(self.provider.submissions), 1)
        self.provider.next_result = {"id": "resp_fixture_1", "status": "completed", "text": "읽기 트래픽이 높다면 어떤 저장 전략을 선택하겠습니까?", "completedAt": self.now, "usage": {"inputTokens": 10, "outputTokens": 20}}
        completed_poll = self.call("GET", f"/api/interviews/{id}/poll").json()
        self.assertIsNone(completed_poll["job"])
        self.assertNotIn("turns", completed_poll)
        completed = self.call("GET", f"/api/interviews/{id}").json()
        self.assertIsNone(completed["job"])
        self.assertEqual(completed["turns"][-1]["role"], "assistant")
        self.provider.next_result = None
        finishing = self.call("POST", f"/api/interviews/{id}", json={"action": "finish", "version": completed["version"], "requestId": str(uuid4())})
        self.assertEqual(finishing.status_code, 200)
        self.assertEqual(finishing.json()["status"], "EVALUATING")
        self.assertEqual(self.provider.submissions[-1].payload["text"]["format"]["name"], "interview_report")
        self.assertEqual(self.call("DELETE", f"/api/interviews/{id}").json(), {"ok": True})
        self.assertIn("resp_fixture_2", self.provider.cancelled)
        self.assertIn("resp_fixture_2", self.provider.deleted)
        self.assertEqual(self.call("GET", f"/api/interviews/{id}").status_code, 404)

    def test_interview_event_stream_relays_answer_deltas_and_finishes_with_the_saved_session(self):
        created, _ = self.create()
        id = created.json()["id"]
        answer = {"action": "answer", "version": 0, "requestId": str(uuid4()), "text": "읽기 비율과 일일 요청 수를 확인하겠습니다."}
        self.assertEqual(self.call("POST", f"/api/interviews/{id}", json=answer).status_code, 200)
        streamed = self.call("GET", f"/api/interviews/{id}/events")
        self.assertEqual(streamed.status_code, 200)
        self.assertTrue(streamed.headers["content-type"].startswith("text/event-stream"))
        self.assertIn('event: delta\ndata: {"text":"질문을 "}', streamed.text)
        self.assertIn('event: delta\ndata: {"text":"만들었습니다."}', streamed.text)
        self.assertIn("event: session", streamed.text)
        saved = self.store.find_session(id, self.owner)
        self.assertEqual(saved["turns"][-1]["text"], "질문을 만들었습니다.")
        self.assertIsNone(saved["job"])

    def test_evaluation_reserve_rejects_an_oversized_history_before_committing_or_inference(self):
        created, _ = self.create()
        id = created.json()["id"]
        previous = self.store.find_session(id, self.owner)
        seeded = deepcopy(previous)
        seeded["version"] += 1
        seeded["turns"].extend({"id": str(uuid4()), "role": "user", "text": "가" * 8000, "at": self.now, "revision": 0, "phase": 0} for _ in range(20))
        self.store.compare_and_swap(previous, seeded)
        document = deepcopy(seeded["revisions"][-1]["document"])
        document["notes"] = "new note"
        result = self.call("POST", f"/api/interviews/{id}", json={"action": "save", "version": seeded["version"], "requestId": str(uuid4()), "document": document})
        self.assertEqual(result.status_code, 413)
        self.assertEqual(self.store.find_session(id, self.owner), seeded)
        self.assertEqual(self.provider.submissions, [])

    def test_storage_compare_and_swap_conflict_returns_409_without_starting_a_job(self):
        created, _ = self.create()
        id = created.json()["id"]
        with patch.object(self.store, "compare_and_swap", return_value=False):
            result = self.call("POST", f"/api/interviews/{id}", json={"action": "answer", "version": 0, "requestId": str(uuid4()), "text": "fixture answer"})
        self.assertEqual(result.status_code, 409)
        self.assertEqual(self.store.find_session(id, self.owner)["version"], 0)
        self.assertEqual(self.provider.submissions, [])

    def test_startup_uses_explicit_fixture_migration_and_never_overwrites_it(self):
        original, _ = self.create()
        target = Path(self.temporary.name) / "migrated.sqlite3"
        with patch.dict("os.environ", {"SEOLGYE_DB_PATH": str(target), "SEOLGYE_LEGACY_DB_PATH": str(self.path)}):
            migrated = create_app(provider=self.provider, secret=SECRET)
            with TestClient(migrated, client=("127.0.0.1", 54321)) as client:
                login = client.post("/api/auth/login", headers={"X-Seolgye-Backend-Secret": SECRET}, json={"username": "owner", "password": "test-password-123"})
                self.assertEqual(login.status_code, 200)
                sessions = client.get("/api/interviews", headers={"X-Seolgye-Backend-Secret": SECRET}).json()["sessions"]
                self.assertEqual([item["id"] for item in sessions], [original.json()["id"]])
        self.assertIsNotNone(self.store.find_session(original.json()["id"], self.owner))


if __name__ == "__main__":
    unittest.main()
