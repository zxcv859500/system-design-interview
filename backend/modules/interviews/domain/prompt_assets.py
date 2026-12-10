"""Typed boundary for the versioned prompt bundle supplied to request builders."""
from typing import TypedDict


class PromptAssets(TypedDict):
    interviewer: str
    phase_review: str
    evaluator: str
    rubric: tuple[str, ...]
    compaction: str
    drawing: str
