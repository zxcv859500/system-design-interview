"""User authentication and model authorization across the full HTTP boundary."""
import tempfile
import unittest
from pathlib import Path
from uuid import uuid4

from fastapi.testclient import TestClient

from backend.main import create_app
from backend.modules.interviews.repository import Store
from backend.tests.test_api import FakeProvider, SECRET
from backend.modules.interviews.domain.validation import DomainError


class ModelsProvider(FakeProvider):
    def __init__(self):
        super().__init__()
        self.connections = []

    async def catalog(self):
        return [{"id": kind, "name": kind, "connected": True,
                 "models": [{"id": model, "name": model}]} for kind, model in
                (("chatgpt", "gpt-6-astra"), ("anthropic", "claude-test"), ("gemini", "gemini-test"), ("openrouter", "vendor/test-model"))]

    async def ensure_model(self, selection):
        for provider in await self.catalog():
            for model in provider["models"]:
                if selection == {"provider": provider["id"], "id": model["id"]}:
                    return {**selection, "name": model["name"]}
        raise DomainError(400, "선택할 수 없는 모델입니다.")

    async def connect(self, provider, api_key):
        self.connections.append(provider)

    async def disconnect(self, provider):
        self.connections.remove(provider)


class AuthApiTests(unittest.TestCase):
    def setUp(self):
        temporary = self.enterContext(tempfile.TemporaryDirectory())
        self.store = Store(Path(temporary) / "test.sqlite3")
        self.provider = ModelsProvider()
        self.app = create_app(store=self.store, provider=self.provider, secret=SECRET)
        self.client = self.enterContext(TestClient(self.app, client=("127.0.0.1", 12345)))

    def call(self, method, path, *, local=True, **kwargs):
        return self.client.request(method, path, headers={"X-Seolgye-Backend-Secret": SECRET,
                                   "X-Seolgye-Admin": "1" if local else "0"}, **kwargs)

    def setup_admin(self):
        result = self.call("POST", "/api/auth/setup", json={"username": "admin", "password": "password-for-test"})
        self.assertEqual(result.status_code, 200, result.text)
        return result.json()["user"]

    def register(self, username):
        result = self.call("POST", "/api/auth/register", json={"username": username, "password": "password-for-test"})
        self.assertEqual(result.status_code, 200, result.text)
        return result.json()["user"]

    def test_setup_only_server_browser_and_protected_routes_require_session(self):
        status = self.call("GET", "/api/auth/session").json()
        self.assertTrue(status["needsSetup"])
        self.assertIsNone(status["user"])
        for path in ("/api/models", "/api/interviews", "/api/problems", "/docs"):
            self.assertEqual(self.call("GET", path).status_code, 401)
        data = {"username": "admin", "password": "password-for-test"}
        self.assertEqual(self.call("POST", "/api/auth/setup", local=False, json=data).status_code, 403)
        self.assertEqual(self.call("POST", "/api/auth/register", json=data).status_code, 409)
        result = self.call("POST", "/api/auth/setup", json=data)
        self.assertEqual(result.status_code, 200)
        self.assertIn("HttpOnly", result.headers["set-cookie"])
        self.assertIn("SameSite=lax", result.headers["set-cookie"])
        self.assertNotIn("password", result.text)
        self.assertEqual(self.call("POST", "/api/auth/setup", json=data).status_code, 409)
        self.assertFalse(self.call("GET", "/api/auth/session").json()["needsSetup"])

    def test_users_cannot_read_mutate_or_delete_other_users_interviews(self):
        admin = self.setup_admin()
        created = self.call("POST", "/api/interviews", json={"problemId": "payment-system", "requestId": str(uuid4())}).json()
        alice = self.register("alice")
        self.assertNotEqual(admin["id"], alice["id"])
        self.assertEqual(self.call("GET", "/api/interviews").json()["sessions"], [])
        path = "/api/interviews/" + created["id"]
        for method, kwargs in (("GET", {}), ("DELETE", {}), ("POST", {"json": {
            "action": "answer", "requestId": str(uuid4()), "version": 0, "text": "spoof"}})):
            self.assertEqual(self.call(method, path, **kwargs).status_code, 404)
        self.assertIsNotNone(self.store.find_session(created["id"], admin["id"]))

    def test_preferences_are_per_account_survive_login_and_pin_interview_model(self):
        self.setup_admin()
        self.register("alice")
        selected = {"provider": "anthropic", "id": "claude-test"}
        self.assertEqual(self.call("POST", "/api/preferences", json={"model": selected}).status_code, 200)
        request_id = str(uuid4())
        result = self.call("POST", "/api/interviews", json={"problemId": "inventory-system", "requestId": request_id})
        self.assertEqual(result.status_code, 201, result.text)
        interview = result.json()
        self.assertEqual(interview["model"]["id"], "claude-test")
        self.register("bob")
        self.assertIsNone(self.call("GET", "/api/auth/session").json()["user"]["preferredModel"])
        self.call("POST", "/api/preferences", json={"model": {"provider": "gemini", "id": "gemini-test"}})
        self.call("POST", "/api/auth/logout", json={})
        self.assertEqual(self.call("GET", "/api/interviews").status_code, 401)
        self.call("POST", "/api/auth/login", json={"username": "alice", "password": "password-for-test"})
        self.assertEqual(self.call("GET", "/api/models").json()["defaultModel"], selected)
        self.call("POST", "/api/preferences", json={"model": {"provider": "gemini", "id": "gemini-test"}})
        old = self.call("GET", "/api/interviews/" + interview["id"]).json()
        self.assertEqual(old["model"]["id"], "claude-test")
        repeat = self.call("POST", "/api/interviews", json={"problemId": "inventory-system", "requestId": request_id})
        self.assertEqual(repeat.status_code, 200)
        changed = self.call("POST", "/api/interviews", json={"problemId": "inventory-system", "requestId": request_id,
                             "model": {"provider": "gemini", "id": "gemini-test"}})
        self.assertEqual(changed.status_code, 409)

    def test_only_local_admin_manages_keys_and_regular_users_cannot_use_personal_plan(self):
        self.setup_admin()
        endpoint = "/api/providers/anthropic"
        self.assertFalse(self.call("GET", "/api/models", local=False).json()["canManage"])
        self.assertEqual(self.call("POST", endpoint, local=False, json={"apiKey": "synthetic-not-a-real-key"}).status_code, 403)
        response = self.call("POST", endpoint, json={"apiKey": "synthetic-not-a-real-key"})
        self.assertEqual(response.status_code, 200)
        self.assertNotIn("synthetic", response.text)
        self.register("alice")
        self.assertNotIn("chatgpt", [item["id"] for item in self.call("GET", "/api/models").json()["providers"]])
        self.assertEqual(self.call("POST", endpoint, json={"apiKey": "synthetic-not-a-real-key"}).status_code, 403)
        self.assertEqual(self.call("DELETE", endpoint).status_code, 403)
        self.assertEqual(self.call("POST", "/api/preferences", json={"model": {"provider": "chatgpt", "id": "gpt-6-astra"}}).status_code, 403)

    def test_logout_invalidates_stolen_old_cookie_and_bad_password_is_generic(self):
        self.setup_admin()
        old_cookie = self.client.cookies.get("__seolgye_session")
        self.call("POST", "/api/auth/logout", json={})
        self.client.cookies.set("__seolgye_session", old_cookie)
        self.assertIsNone(self.call("GET", "/api/auth/session").json()["user"])
        errors = [self.call("POST", "/api/auth/login", json={"username": name, "password": "incorrect-password"})
                  for name in ("admin", "nobody")]
        self.assertTrue(all(result.status_code == 401 for result in errors))
        self.assertEqual(errors[0].json(), errors[1].json())

    def test_openrouter_vendor_model_is_remembered_but_path_injection_is_rejected(self):
        self.setup_admin()
        self.register("alice")
        model = {"provider": "openrouter", "id": "vendor/test-model"}
        self.assertEqual(self.call("POST", "/api/preferences", json={"model": model}).status_code, 200)
        self.assertEqual(self.call("GET", "/api/auth/session").json()["user"]["preferredModel"], model)
        created = self.call("POST", "/api/interviews", json={"problemId": "payment-system", "requestId": str(uuid4())})
        self.assertEqual(created.status_code, 201)
        self.assertEqual(created.json()["model"]["provider"], "openrouter")
        for identifier in ("../secret", "vendor/../key", "https://evil.example/model", "vendor//model"):
            self.assertEqual(self.call("POST", "/api/preferences", json={"model": {**model, "id": identifier}}).status_code, 400)


if __name__ == "__main__":
    unittest.main()
