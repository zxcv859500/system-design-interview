"""Authentication and one-time legacy ownership migration against isolated SQLite DBs."""
from concurrent.futures import ThreadPoolExecutor
import hashlib
import os
from pathlib import Path
import sqlite3
import tempfile
import unittest

from backend.tests.factories import create_session
from backend.modules.accounts.repository import AccountRepository
from backend.modules.accounts.service import AuthService, LOGIN_ATTEMPTS, MAX_RATE_BUCKETS, SESSION_TTL_SECONDS, verify_password
from backend.modules.interviews.repository import Store
from backend.modules.interviews.domain.validation import DomainError, js_stringify


PASSWORD = "테스트 비밀번호 1234"


class AuthServiceTests(unittest.TestCase):
    def setUp(self):
        self.directory = tempfile.TemporaryDirectory()
        self.addCleanup(self.directory.cleanup)
        self.path = Path(self.directory.name) / "interviews.sqlite3"
        self.store = Store(self.path)
        self.repository = AccountRepository(self.path)
        self.now = 1_800_000_000.0
        self.service = AuthService(self.repository, clock=lambda: self.now)

    def rows(self, sql, values=()):
        with sqlite3.connect(self.path) as connection:
            connection.row_factory = sqlite3.Row
            return [dict(row) for row in connection.execute(sql, values)]

    def test_setup_migrates_only_legacy_owner_without_changing_records_or_quotas(self):
        legacy = create_session("original-interview", "local_seedy", "payment-system", int(self.now * 1000))
        other = create_session("other-interview", "other-owner", "inventory-system", int(self.now * 1000))
        self.assertTrue(self.store.insert_session(legacy))
        self.assertTrue(self.store.insert_session(other))
        with sqlite3.connect(self.path) as connection:
            connection.execute("UPDATE daily_usage SET count=7,token='pending-operation' WHERE owner_day LIKE 'local_seedy:%'")
            connection.execute("INSERT INTO daily_usage(owner_day,count,token) VALUES('localXseedy:2030-01-01',4,NULL)")
        before_quota = self.rows("SELECT * FROM daily_usage WHERE substr(owner_day,1,12)='local_seedy:'")[0]
        public, token = self.service.setup("  Admin.User  ", PASSWORD)
        self.assertEqual(public["username"], "admin.user")
        self.assertEqual(public["role"], "admin")
        self.assertNotIn("passwordHash", public)
        self.assertEqual(public, self.service.current_user(token))
        self.assertIsNone(self.store.find_session(legacy["id"], "local_seedy"))
        moved = self.store.find_session(legacy["id"], public["id"])
        self.assertEqual(moved, {**legacy, "owner": public["id"]})
        self.assertEqual(self.store.find_session(other["id"], other["owner"]), other)
        quota = self.rows("SELECT * FROM daily_usage WHERE owner_day=?", (public["id"] + before_quota["owner_day"][len("local_seedy"):],))[0]
        self.assertEqual((quota["count"], quota["token"]), (7, "pending-operation"))
        self.assertEqual(self.rows("SELECT * FROM daily_usage WHERE substr(owner_day,1,12)='local_seedy:'"), [])
        self.assertEqual(self.rows("SELECT count FROM daily_usage WHERE owner_day='localXseedy:2030-01-01'")[0]["count"], 4)
        self.assertEqual(os.stat(self.path).st_mode & 0o777, 0o600)

    def test_first_admin_setup_is_atomic_when_two_callers_race(self):
        other_service = AuthService(AccountRepository(self.path), clock=lambda: self.now)
        def setup(service, name):
            try:
                return service.setup(name, PASSWORD)
            except DomainError as error:
                return error.status
        with ThreadPoolExecutor(max_workers=2) as pool:
            outcomes = [future.result() for future in (
                pool.submit(setup, self.service, "admin-one"), pool.submit(setup, other_service, "admin-two"))]
        self.assertEqual(sum(isinstance(outcome, tuple) for outcome in outcomes), 1)
        self.assertIn(409, outcomes)
        self.assertEqual(len(self.rows("SELECT * FROM users WHERE role='admin'")), 1)
        self.assertEqual(len(self.rows("SELECT * FROM auth_sessions")), 1)

    def test_failed_legacy_migration_rolls_back_account_and_session(self):
        with sqlite3.connect(self.path) as connection:
            connection.execute("INSERT INTO interviews(id,owner,version,created_at,updated_at,payload) VALUES('bad','local_seedy',0,1,1,'not-json')")
        with self.assertRaises(ValueError):
            self.service.setup("admin", PASSWORD)
        self.assertFalse(self.service.has_users())
        self.assertEqual(self.rows("SELECT * FROM auth_sessions"), [])
        self.assertEqual(self.rows("SELECT owner,payload FROM interviews WHERE id='bad'"), [{"owner": "local_seedy", "payload": "not-json"}])

    def test_registration_requires_setup_and_cannot_create_another_admin(self):
        with self.assertRaises(DomainError) as error:
            self.service.register("alice", PASSWORD)
        self.assertEqual(error.exception.status, 409)
        self.service.setup("admin", PASSWORD)
        user, token = self.service.register("Alice", PASSWORD)
        self.assertEqual(user["role"], "user")
        self.assertEqual(user["username"], "alice")
        self.assertEqual(self.service.current_user(token), user)
        for action in (lambda: self.service.setup("another-admin", PASSWORD), lambda: self.service.register("ALICE", PASSWORD)):
            with self.assertRaises(DomainError) as error:
                action()
            self.assertEqual(error.exception.status, 409)
        self.assertEqual(len(self.rows("SELECT id FROM users")), 2)

    def test_password_hashes_are_salted_and_sessions_store_only_digest(self):
        admin, token = self.service.setup("admin", PASSWORD)
        self.service.register("alice", PASSWORD)
        hashes = [row["password_hash"] for row in self.rows("SELECT password_hash FROM users")]
        self.assertNotEqual(hashes[0], hashes[1])
        self.assertTrue(all(verify_password(PASSWORD, value) for value in hashes))
        self.assertTrue(all(not verify_password("wrong-password", value) for value in hashes))
        self.assertTrue(all(PASSWORD not in value for value in hashes))
        sessions = self.rows("SELECT token_hash,user_id,expires_at FROM auth_sessions WHERE user_id=?", (admin["id"],))
        self.assertEqual(sessions[0]["token_hash"], hashlib.sha256(token.encode()).hexdigest())
        self.assertNotEqual(sessions[0]["token_hash"], token)
        self.assertEqual(sessions[0]["expires_at"], int((self.now + SESSION_TTL_SECONDS) * 1000))
        self.assertNotIn("password", js_stringify(admin).lower())
        self.assertFalse(verify_password(PASSWORD, "scrypt$1073741824$8$1$00$00"))
        self.assertFalse(verify_password(PASSWORD, "malformed"))

    def test_login_error_does_not_reveal_whether_username_exists(self):
        self.service.setup("admin", PASSWORD)
        errors = []
        for username in ("admin", "not-registered", None, {"bad": "value"}):
            with self.assertRaises(DomainError) as error:
                self.service.login(username, "wrong-password")
            errors.append((error.exception.status, error.exception.message))
        self.assertEqual(len(set(errors)), 1)
        self.assertEqual(errors[0][0], 401)
        public, token = self.service.login("ADMIN", PASSWORD)
        self.assertEqual(public, self.service.current_user(token))

    def test_invalid_username_never_aliases_a_real_invalid_account(self):
        self.service.setup("invalid", PASSWORD)
        with self.assertRaises(DomainError) as error:
            self.service.login({}, PASSWORD)
        self.assertEqual(error.exception.status, 401)

    def test_account_sessions_and_model_preferences_are_isolated(self):
        admin, admin_token = self.service.setup("admin", PASSWORD)
        alice, alice_token = self.service.register("alice", PASSWORD)
        model = {"provider": "anthropic", "id": "claude-sonnet-5"}
        updated = self.service.set_preference(alice["id"], model)
        self.assertEqual(updated["preferredModel"], model)
        self.assertEqual(self.service.current_user(alice_token)["preferredModel"], model)
        self.assertIsNone(self.service.current_user(admin_token)["preferredModel"])
        self.service.logout(alice_token)
        self.assertIsNone(self.service.current_user(alice_token))
        self.assertEqual(self.service.current_user(admin_token)["id"], admin["id"])
        logged_in, _ = self.service.login("alice", PASSWORD)
        self.assertEqual(logged_in["preferredModel"], model)
        self.assertIsNone(self.service.set_preference(alice["id"], None)["preferredModel"])

    def test_preference_shape_validation_precedes_persistence(self):
        admin, _ = self.service.setup("admin", PASSWORD)
        for model in ({"provider": "chatgpt", "id": "gpt-6-astra", "secret": "bad"},
                      {"provider": [], "id": "x"}, {"provider": "unknown", "id": "x"},
                      {"provider": "gemini", "id": "https://not-a-model"}, {"provider": "gemini", "id": "a" * 129},
                      [], "gpt-6-astra"):
            with self.subTest(model=model), self.assertRaises(DomainError) as error:
                self.service.set_preference(admin["id"], model)
            self.assertEqual(error.exception.status, 400)
        self.assertIsNone(self.repository.find_by_id(admin["id"])["preferredModel"])
        with self.assertRaises(DomainError) as error:
            self.service.set_preference("missing-user", None)
        self.assertEqual(error.exception.status, 401)

    def test_model_id_limits_are_provider_specific_and_preserve_previous_preference(self):
        admin, _ = self.service.setup("admin", PASSWORD)
        for provider, maximum, prefix in (("chatgpt", 128, ""), ("anthropic", 128, ""),
                                          ("gemini", 128, ""), ("openrouter", 160, "vendor/")):
            with self.subTest(provider=provider):
                model = {"provider": provider, "id": prefix + "a" * (maximum - len(prefix))}
                self.assertEqual(self.service.set_preference(admin["id"], model)["preferredModel"], model)
                with self.assertRaises(DomainError) as error:
                    self.service.set_preference(admin["id"], {**model, "id": model["id"] + "a"})
                self.assertEqual(error.exception.status, 400)
                self.assertEqual(self.repository.find_by_id(admin["id"])["preferredModel"], model)

    def test_session_expiry_logout_and_malformed_tokens_fail_closed(self):
        _, token = self.service.setup("admin", PASSWORD)
        for invalid in (None, "", "a" * 42, "a" * 44, token + "\n", {}, 1):
            self.assertIsNone(self.service.current_user(invalid))
            self.service.logout(invalid)
        self.now += SESSION_TTL_SECONDS - 1
        self.assertIsNotNone(self.service.current_user(token))
        self.now += 1
        self.assertIsNone(self.service.current_user(token))
        self.assertEqual(self.rows("SELECT * FROM auth_sessions"), [])
        _, next_token = self.service.login("admin", PASSWORD)
        self.service.logout(next_token)
        self.service.logout(next_token)
        self.assertIsNone(self.service.current_user(next_token))

    def test_login_attempts_are_bounded_and_expire(self):
        self.service.setup("admin", PASSWORD)
        for _ in range(LOGIN_ATTEMPTS):
            with self.assertRaises(DomainError) as error:
                self.service.login("admin", "wrong-password", remote_key="test-client")
            self.assertEqual(error.exception.status, 401)
        with self.assertRaises(DomainError) as error:
            self.service.login("admin", PASSWORD, remote_key="test-client")
        self.assertEqual(error.exception.status, 429)
        self.now += 301
        public, _ = self.service.login("admin", PASSWORD, remote_key="test-client")
        self.assertEqual(public["role"], "admin")

    def test_rate_limiter_does_not_grow_without_bound(self):
        for index in range(MAX_RATE_BUCKETS + 20):
            self.service._attempt(f"user-{index}", f"remote-{index}")
        self.assertLessEqual(len(self.service._attempts), MAX_RATE_BUCKETS)

    def test_new_logins_revoke_only_oldest_sessions_above_eight(self):
        admin, first = self.service.setup("admin", PASSWORD)
        tokens = [first]
        for _ in range(8):
            self.now += 1
            tokens.append(self.service.login("admin", PASSWORD)[1])
        self.assertIsNone(self.service.current_user(tokens[0]))
        self.assertTrue(all(self.service.current_user(token)["id"] == admin["id"] for token in tokens[1:]))
        self.assertEqual(len(self.rows("SELECT * FROM auth_sessions")), 8)

    def test_input_limits_reject_invalid_usernames_passwords_and_unicode_surrogates(self):
        for name in ("ab", "a" * 41, "한글아이디", "name with spaces", "admin@example.com", [], None):
            with self.subTest(name=name), self.assertRaises(DomainError) as error:
                self.service.setup(name, PASSWORD)
            self.assertEqual(error.exception.status, 400)
        for password in ("short", "x" * 129, "\ud800" * 10, {}, None):
            with self.subTest(password=password), self.assertRaises(DomainError) as error:
                self.service.setup("admin", password)
            self.assertEqual(error.exception.status, 400)
        self.assertFalse(self.service.has_users())


if __name__ == "__main__":
    unittest.main()
