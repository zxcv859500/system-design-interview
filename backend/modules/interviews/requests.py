"""Build provider requests from a versioned catalog before crossing the model boundary."""
from backend.modules.models.domain import LEGACY_MODEL
from backend.modules.models.ports import GenerationRequest, OutputPolicy
from backend.modules.problems.ports import ProblemRepository
from .domain.context import COMPACTION_OUTPUT_LIMIT
from .domain.prompts import INTERVIEW_OUTPUT_LIMIT, build_response_request
from .domain.report import REPORT_OUTPUT_LIMIT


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
                                      private_problem=self.problems.get_private_problem(identifier, version))

    def generation(self, session: dict) -> GenerationRequest:
        return GenerationRequest(payload=self.build(session), selection=session.get("model") or LEGACY_MODEL,
                                 output_limit=output_policy(session))
