"""Build provider requests from a versioned catalog before crossing the model boundary."""
from functools import lru_cache
import json
from pathlib import Path

from backend.modules.models.domain import LEGACY_MODEL
from backend.modules.models.ports import GenerationRequest, OutputPolicy
from backend.modules.problems.ports import ProblemRepository
from .domain.context import COMPACTION_OUTPUT_LIMIT
from .domain.prompt_assets import PromptAssets
from .domain.prompts import INTERVIEW_OUTPUT_LIMIT, build_response_request
from .domain.report import REPORT_OUTPUT_LIMIT
from .domain.session import (LEGACY_PROMPT_VERSION, PREVIOUS_PROMPT_VERSION, PROMPT_VERSION,
                             V3_PROMPT_VERSION, V4_PROMPT_VERSION, V5_PROMPT_VERSION)

_PROMPT_ROOT = Path(__file__).parent / "domain" / "prompt_templates" / "ko"
_PROMPT_DIRECTORIES = {
    LEGACY_PROMPT_VERSION: LEGACY_PROMPT_VERSION,
    PREVIOUS_PROMPT_VERSION: PREVIOUS_PROMPT_VERSION,
    V3_PROMPT_VERSION: V3_PROMPT_VERSION,
    V4_PROMPT_VERSION: V4_PROMPT_VERSION,
    V5_PROMPT_VERSION: V5_PROMPT_VERSION,
    PROMPT_VERSION: PROMPT_VERSION,
}


def _read_prompt_text(path: Path) -> str:
    try:
        return path.read_text(encoding="utf-8").removesuffix("\n")
    except OSError as error:
        raise RuntimeError(f"Missing prompt asset: {path.name}") from error


@lru_cache(maxsize=4)
def _load_prompt_assets(directory_name: str) -> PromptAssets:
    directory = _PROMPT_ROOT / directory_name
    try:
        rubric = json.loads(_read_prompt_text(directory / "rubric.json"))
    except json.JSONDecodeError as error:
        raise RuntimeError(f"Invalid rubric asset for {directory_name}") from error
    if (not isinstance(rubric, list) or len(rubric) != 6
            or any(not isinstance(item, str) or not item.strip() for item in rubric)):
        raise RuntimeError(f"Invalid rubric asset for {directory_name}")
    return PromptAssets(
        interviewer=_read_prompt_text(directory / "interviewer.md"),
        phase_review=_read_prompt_text(directory / "phase-review.md"),
        evaluator=_read_prompt_text(directory / "evaluator.md"),
        rubric=tuple(rubric),
        compaction=_read_prompt_text(directory / "compaction.md"),
        drawing=_read_prompt_text(_PROMPT_ROOT / "drawing.md"),
    )


def get_prompt_assets(prompt_version: str | None) -> PromptAssets:
    """Return the pinned prompt bundle, using v4 for unknown stored versions."""
    directory_name = (_PROMPT_DIRECTORIES.get(prompt_version, V4_PROMPT_VERSION)
                      if isinstance(prompt_version, str) else V4_PROMPT_VERSION)
    return _load_prompt_assets(directory_name)


def output_policy(session: dict) -> OutputPolicy:
    job = session["job"]
    if job["kind"] == "evaluation":
        return OutputPolicy(REPORT_OUTPUT_LIMIT)
    if job.get("contextPlan"):
        return OutputPolicy(COMPACTION_OUTPUT_LIMIT)
    return OutputPolicy(INTERVIEW_OUTPUT_LIMIT, json_encoded=True)


class InterviewRequests:
    def __init__(self, problems: ProblemRepository):
        self.problems = problems

    def build(self, session: dict) -> dict:
        identifier, version = session["problemId"], session["problemVersion"]
        return build_response_request(session, problem=self.problems.get_problem(identifier, version),
                                      private_problem=self.problems.get_private_problem(identifier, version),
                                      prompt_assets=get_prompt_assets(session.get("promptVersion")))

    def generation(self, session: dict) -> GenerationRequest:
        return GenerationRequest(payload=self.build(session), selection=session.get("model") or LEGACY_MODEL,
                                 output_limit=output_policy(session))
