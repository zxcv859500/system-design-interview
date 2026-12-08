"""Read-only catalog use cases; the public response never contains private seeds."""
from backend.core.errors import DomainError
from .ports import ProblemRepository


class ProblemService:
    def __init__(self, repository: ProblemRepository):
        self.repository = repository

    def catalog(self) -> dict:
        return {"problems": self.repository.list_public_problems(), "sets": self.repository.list_sets()}

    def require_problem(self, problem_id: str) -> dict:
        problem = self.repository.get_problem(problem_id)
        if problem is None:
            raise DomainError(400, "문제를 찾을 수 없습니다.")
        return problem

    def get_problem(self, problem_id: str, version: str | None = None) -> dict | None:
        return self.repository.get_problem(problem_id, version)

    def get_private_problem(self, problem_id: str, version: str | None = None) -> dict | None:
        return self.repository.get_private_problem(problem_id, version)
