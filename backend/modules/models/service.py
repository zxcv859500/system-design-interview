"""Model availability and account-level selection rules, independent of HTTP."""
from backend.core.errors import DomainError
from backend.core.validation import invalid, validate_object, validate_string
from .domain import LEGACY_MODEL, validate_model
from .ports import ModelProvider


class ModelService:
    def __init__(self, provider: ModelProvider):
        self.provider = provider

    async def catalog(self, user):
        providers = await self.provider.catalog()
        if user["role"] != "admin":
            providers = [item for item in providers if item["id"] != "chatgpt"]
        choices = [{"provider": item["id"], "id": model["id"]} for item in providers if item["connected"] for model in item["models"]]
        preferred = user.get("preferredModel")
        default = preferred if preferred in choices else LEGACY_MODEL if LEGACY_MODEL in choices else choices[0] if choices else None
        return {"providers": providers, "defaultModel": default, "preferredModel": preferred}

    async def select(self, user, selection=None):
        if selection is None:
            selection = user.get("preferredModel") or (await self.catalog(user))["defaultModel"]
        if not selection:
            raise DomainError(409, "연결된 모델이 없습니다. 관리자에게 모델 연결을 요청해 주세요.")
        if not isinstance(selection, dict):
            invalid()
        selection = validate_model({key: selection.get(key) for key in ("provider", "id")})
        if selection["provider"] == "chatgpt" and user["role"] != "admin":
            raise DomainError(403, "ChatGPT 개인 플랜은 연결한 관리자만 사용할 수 있습니다. 서버 API 모델을 선택해 주세요.")
        return await self.provider.ensure_model(selection)

    @staticmethod
    def _manage(user, provider, server_browser):
        if user["role"] != "admin" or not server_browser:
            raise DomainError(403, "모델 연결은 서버 컴퓨터의 관리자 계정에서 관리해 주세요.")
        if provider not in ("anthropic", "gemini", "openrouter"):
            raise DomainError(400, "지원하지 않는 제공자입니다.")

    async def connect(self, user, provider, data, *, server_browser):
        self._manage(user, provider, server_browser)
        data = validate_object(data, {"apiKey"})
        await self.provider.connect(provider, validate_string(data["apiKey"], 4096, 10))
        return await self.catalog(user)

    async def disconnect(self, user, provider, *, server_browser):
        self._manage(user, provider, server_browser)
        await self.provider.disconnect(provider)
        return await self.catalog(user)
