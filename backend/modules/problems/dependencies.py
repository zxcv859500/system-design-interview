from fastapi import Request
from .service import ProblemService


def get_problem_service(request: Request) -> ProblemService:
    return request.app.state.problems
