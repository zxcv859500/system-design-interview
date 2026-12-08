"""Account creation, password verification, opaque sessions, and login throttling."""
from __future__ import annotations

from collections import OrderedDict, deque
import hashlib
import hmac
import re
import secrets
from threading import Lock
import time

from .ports import AccountRepository, ModelSelector
from .domain import SetupComplete, SetupRequired, UsernameTaken, normalize_username as _username, valid_password as _valid_password, public_user as _public
from backend.core.errors import DomainError
from backend.modules.models.domain import validate_model


SESSION_TTL_SECONDS = 7 * 24 * 60 * 60
SESSION_PATTERN = re.compile(r"[A-Za-z0-9_-]{43}\Z")
PASSWORD_N, PASSWORD_R, PASSWORD_P = 2**14, 8, 1
MAX_RATE_BUCKETS = 2_048
RATE_WINDOW_SECONDS = 300
LOGIN_ATTEMPTS = 8
REMOTE_ATTEMPTS = 60


def hash_password(password: str) -> str:
    salt = secrets.token_bytes(16)
    digest = hashlib.scrypt(password.encode("utf-8"), salt=salt, n=PASSWORD_N, r=PASSWORD_R, p=PASSWORD_P,
                            dklen=32, maxmem=64 * 1024 * 1024)
    return f"scrypt${PASSWORD_N}${PASSWORD_R}${PASSWORD_P}${salt.hex()}${digest.hex()}"


def verify_password(password: str, encoded: str) -> bool:
    try:
        algorithm, n, r, p, salt_hex, digest_hex = encoded.split("$")
        if (algorithm, n, r, p) != ("scrypt", str(PASSWORD_N), str(PASSWORD_R), str(PASSWORD_P)):
            return False
        salt, expected = bytes.fromhex(salt_hex), bytes.fromhex(digest_hex)
        if len(salt) != 16 or len(expected) != 32:
            return False
        actual = hashlib.scrypt(password.encode("utf-8"), salt=salt, n=PASSWORD_N, r=PASSWORD_R, p=PASSWORD_P,
                                dklen=32, maxmem=64 * 1024 * 1024)
        return hmac.compare_digest(actual, expected)
    except (AttributeError, TypeError, ValueError, UnicodeError):
        return False








def _token_hash(token: str) -> str:
    return hashlib.sha256(token.encode("ascii")).hexdigest()


class AuthService:
    def __init__(self, repository: AccountRepository, *, models: ModelSelector | None = None, clock=None):
        self.repository = repository
        self.models = models
        self.clock = clock or time.time
        self._attempts = OrderedDict()
        self._lock = Lock()
        self._dummy_password = hash_password(secrets.token_urlsafe(32))

    def _now(self) -> int:
        return int(self.clock() * 1_000)

    @staticmethod
    def _bucket(prefix: str, value) -> str:
        # Remote identifiers and submitted names never enter logs or grow keys unboundedly.
        text = value if isinstance(value, str) else "invalid"
        return prefix + hashlib.sha256(text[:256].encode("utf-8", errors="replace")).hexdigest()

    def _attempt(self, username: str, remote_key: str, *, registration=False) -> str:
        now = self.clock()
        account_key = self._bucket("register:" if registration else "login:", username)
        remote = self._bucket("remote:", remote_key)
        with self._lock:
            for key in list(self._attempts):
                recent = self._attempts[key]
                while recent and recent[0] <= now - RATE_WINDOW_SECONDS:
                    recent.popleft()
                if not recent:
                    del self._attempts[key]
            for key, limit in ((account_key, LOGIN_ATTEMPTS), (remote, REMOTE_ATTEMPTS)):
                if len(self._attempts.get(key, ())) >= limit:
                    raise DomainError(429, "로그인 시도가 너무 많습니다. 잠시 후 다시 시도해 주세요.")
            while len(self._attempts) > MAX_RATE_BUCKETS - 2:
                self._attempts.popitem(last=False)
            for key in (account_key, remote):
                self._attempts.setdefault(key, deque()).append(now)
                self._attempts.move_to_end(key)
        return account_key

    def _clear_account_attempts(self, key: str) -> None:
        with self._lock:
            self._attempts.pop(key, None)

    def has_users(self) -> bool:
        return self.repository.has_users()

    def _create(self, username, password, *, first_admin: bool, remote_key: str) -> tuple[dict, str]:
        name = _username(username)
        if not _valid_password(password):
            raise DomainError(400, "비밀번호는 10~128자로 입력해 주세요.")
        attempt = self._attempt(name, remote_key, registration=True)
        if first_admin and self.has_users():
            raise DomainError(409, "초기 관리자 설정이 이미 완료되었습니다.")
        if not first_admin and not self.has_users():
            raise DomainError(409, "먼저 서버에서 초기 관리자 설정을 완료해 주세요.")
        token = secrets.token_urlsafe(32)
        now = self._now()
        try:
            user = self.repository.create_user(name, hash_password(password), now, _token_hash(token),
                                               now + SESSION_TTL_SECONDS * 1_000, first_admin=first_admin)
        except SetupComplete:
            raise DomainError(409, "초기 관리자 설정이 이미 완료되었습니다.") from None
        except SetupRequired:
            raise DomainError(409, "먼저 서버에서 초기 관리자 설정을 완료해 주세요.") from None
        except UsernameTaken:
            raise DomainError(409, "이미 사용 중인 아이디입니다.") from None
        self._clear_account_attempts(attempt)
        return _public(user), token

    def setup(self, username, password, *, remote_key: str = "local") -> tuple[dict, str]:
        return self._create(username, password, first_admin=True, remote_key=remote_key)

    def register(self, username, password, *, remote_key: str = "local") -> tuple[dict, str]:
        return self._create(username, password, first_admin=False, remote_key=remote_key)

    def login(self, username, password, *, remote_key: str = "local") -> tuple[dict, str]:
        valid_name = True
        try:
            name = _username(username)
        except DomainError:
            name = "invalid"
            valid_name = False
        attempt = self._attempt(name, remote_key)
        valid_input = _valid_password(password)
        user = self.repository.find_by_username(name) if valid_name else None
        checked = verify_password(password if valid_input else "invalid-password", user["passwordHash"] if user else self._dummy_password)
        if not valid_input or not user or not checked:
            raise DomainError(401, "아이디 또는 비밀번호를 확인해 주세요.")
        token = secrets.token_urlsafe(32)
        now = self._now()
        self.repository.create_session(user["id"], _token_hash(token), now + SESSION_TTL_SECONDS * 1_000, now)
        self._clear_account_attempts(attempt)
        return _public(user), token

    def logout(self, token) -> None:
        if isinstance(token, str) and SESSION_PATTERN.fullmatch(token):
            self.repository.delete_session(_token_hash(token))

    def current_user(self, token) -> dict | None:
        if not isinstance(token, str) or not SESSION_PATTERN.fullmatch(token):
            return None
        user = self.repository.user_for_session(_token_hash(token), self._now())
        return _public(user) if user else None

    def set_preference(self, user_id: str, model) -> dict:
        if model is not None:
            try:
                model = validate_model(model)
            except DomainError:
                raise DomainError(400, "유효한 제공자와 모델을 선택해 주세요.") from None
        user = self.repository.set_preference(user_id, model)
        if user is None:
            raise DomainError(401, "로그인이 필요합니다.")
        return _public(user)

    async def choose_preference(self, user: dict, selection: dict) -> dict:
        if self.models is None:
            raise RuntimeError("A model selector must be wired for preference changes")
        selected = await self.models.select(user, validate_model(selection))
        return self.set_preference(user["id"], {key: selected[key] for key in ("provider", "id")})
