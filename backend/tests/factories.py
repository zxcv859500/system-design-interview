"""Test composition: real seed catalog plus explicit domain and model dependencies."""
from functools import lru_cache
from pathlib import Path
from tempfile import TemporaryDirectory
from backend.modules.problems.repository import SQLiteProblemRepository
from backend.modules.problems.seeds import load_seeds
from backend.modules.interviews.domain import create_session as domain_create_session
from backend.modules.interviews.requests import InterviewRequests
from backend.modules.interviews.jobs import JobService

_directory = TemporaryDirectory(prefix="seolgye-test-catalog-")


@lru_cache(maxsize=1)
def problem_catalog():
    repository = SQLiteProblemRepository(Path(_directory.name) / "catalog.sqlite3")
    repository.synchronize(load_seeds())
    return repository


def create_session(identifier, owner, problem_id, now, *, model=None):
    return domain_create_session(identifier, owner, problem_catalog().get_problem(problem_id), now, model=model)


def build_response_request(session):
    return InterviewRequests(problem_catalog()).build(session)


def generation_request(session):
    return InterviewRequests(problem_catalog()).generation(session)


def make_job_service(store, provider):
    return JobService(store, provider, InterviewRequests(problem_catalog()))


def get_private_problem(identifier):
    return problem_catalog().get_private_problem(identifier)


def list_public_problems():
    return problem_catalog().list_public_problems()
