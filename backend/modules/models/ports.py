"""Model transport contracts, independent of any feature's prompts or records."""
from dataclasses import dataclass
from collections.abc import AsyncIterator
from typing import Protocol


@dataclass(frozen=True)
class OutputPolicy:
    max_chars: int
    json_encoded: bool = False

    def __post_init__(self):
        if type(self.max_chars) is not int or self.max_chars < 1 or type(self.json_encoded) is not bool:
            raise ValueError("Invalid model output policy")


@dataclass(frozen=True)
class GenerationRequest:
    payload: dict
    selection: dict
    output_limit: OutputPolicy


class ModelProvider(Protocol):
    async def catalog(self) -> list[dict]: ...
    async def ensure_model(self, selection: dict) -> dict: ...
    async def connect(self, provider: str, api_key: str) -> dict: ...
    async def disconnect(self, provider: str) -> dict: ...
    async def submit_response(self, request: GenerationRequest) -> dict: ...
    async def retrieve_response(self, response_id: str, output_limit: OutputPolicy) -> dict: ...
    def stream_response(self, response_id: str, output_limit: OutputPolicy) -> AsyncIterator[dict]: ...
    async def cancel_response(self, response_id: str) -> None: ...
    async def delete_response(self, response_id: str) -> None: ...
    async def aclose(self) -> None: ...
