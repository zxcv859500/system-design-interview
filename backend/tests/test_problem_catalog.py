"""JSON seeds become a persistent, versioned catalog without exposing interviewer data."""
from copy import deepcopy
import json
import sqlite3
from uuid import uuid4

import pytest
from fastapi.testclient import TestClient

from backend.app import create_app
from backend.modules.interviews.domain import create_session, mutate_session
from backend.modules.interviews.repository import Store
from backend.modules.interviews.requests import InterviewRequests
from backend.modules.problems.dependencies import get_problem_service
from backend.modules.problems.repository import SQLiteProblemRepository
from backend.modules.problems.seeds import load_seeds, validate_seeds
from backend.tests.test_api import FakeProvider, SECRET


@pytest.fixture
def catalog(tmp_path):
    repository = SQLiteProblemRepository(tmp_path / "catalog.sqlite3")
    seeds = load_seeds()
    repository.synchronize(seeds)
    return repository, seeds


def test_seed_sync_is_idempotent_persistent_and_sets_reference_real_problems(catalog):
    repository, seeds = catalog
    repository.synchronize(seeds)
    reopened = SQLiteProblemRepository(repository.path)
    assert reopened.list_public_problems() == seeds.public
    assert reopened.list_sets() == seeds.sets
    assert len(seeds.public) == 15 and len(seeds.sets) == 7
    assert {"ticket-booking", "ride-hailing", "video-streaming", "web-crawler", "trending-top-k", "ad-click-aggregator"} <= {p["id"] for p in seeds.public}
    assert all(set(s["problem_ids"]) <= {p["id"] for p in seeds.public} for s in seeds.sets)
    with sqlite3.connect(repository.path) as db:
        assert db.execute("SELECT count(*) FROM problem_versions").fetchone()[0] == len(seeds.public)
    # Reads are independent objects, not mutable module globals.
    returned = reopened.get_problem(seeds.public[0]["id"])
    returned["title"] = "changed by caller"
    assert reopened.get_problem(seeds.public[0]["id"])["title"] == seeds.public[0]["title"]


def test_new_version_preserves_old_session_prompt_and_private_conditions(catalog):
    repository, seeds = catalog
    previous = seeds.public[0]
    session = create_session("old-session", "owner", previous, 1000)
    next_seeds = deepcopy(seeds)
    next_seeds.public[0].update(version="1.1.0", title="새로운 버전 제목", prompt="새로운 버전의 공개 문제")
    next_seeds.private[0]["problem_version"] = "1.1.0"
    next_seeds.private[0]["clarifications"][0]["value"] = "새로운 비공개 조건"
    repository.synchronize(next_seeds)
    assert repository.get_problem(previous["id"])["version"] == "1.1.0"
    assert repository.get_problem(previous["id"], "1.0.0") == previous
    assert repository.get_private_problem(previous["id"], "1.0.0") == seeds.private[0]
    session = mutate_session(session, {"action": "answer", "requestId": str(uuid4()), "version": 0, "text": "요구사항을 확인하겠습니다."}, 1100)
    request = InterviewRequests(repository).generation(session)
    assert previous["prompt"] in request.payload["instructions"]
    assert "새로운 버전의 공개 문제" not in request.payload["instructions"]
    assert "새로운 비공개 조건" not in request.payload["instructions"]


def test_seed_conflict_rolls_back_entire_catalog_update(catalog):
    repository, seeds = catalog
    changed = deepcopy(seeds)
    changed.public[0]["version"] = "2.0.0"
    changed.private[0]["problem_version"] = "2.0.0"
    changed.public[1]["title"] = "버전 증가 없는 변경"
    changed.sets.reverse()
    with pytest.raises(ValueError, match="version bump"):
        repository.synchronize(changed)
    assert repository.get_problem(seeds.public[0]["id"], "2.0.0") is None
    assert repository.list_public_problems() == seeds.public
    assert repository.list_sets() == seeds.sets


def test_catalog_removal_hides_problem_but_keeps_version_for_existing_interview(catalog):
    repository, seeds = catalog
    removed_id = seeds.public[0]["id"]
    changed = deepcopy(seeds)
    changed.public.pop(0)
    changed.private.pop(0)
    for collection in changed.sets:
        collection["problem_ids"] = [p for p in collection["problem_ids"] if p != removed_id]
    repository.synchronize(changed)
    assert repository.get_problem(removed_id) is None
    assert repository.get_problem(removed_id, "1.0.0") == seeds.public[0]


@pytest.mark.parametrize("damage", ["missing-private", "invalid-set-member", "duplicate-problem", "private-in-public"])
def test_invalid_seed_is_rejected_before_db_changes(catalog, damage):
    repository, seeds = catalog
    invalid = deepcopy(seeds)
    if damage == "missing-private":
        invalid.private.pop()
    elif damage == "invalid-set-member":
        invalid.sets[0]["problem_ids"].append("nonexistent")
    elif damage == "duplicate-problem":
        invalid.public.append(deepcopy(invalid.public[0]))
    else:
        invalid.public[0]["clarifications"] = invalid.private[0]["clarifications"]
    with pytest.raises(ValueError):
        repository.synchronize(invalid)
    assert repository.list_public_problems() == seeds.public
    assert repository.list_sets() == seeds.sets


def test_http_catalog_uses_database_and_each_seed_starts_a_real_domain_session(tmp_path):
    store, provider = Store(tmp_path / "app.sqlite3"), FakeProvider()
    app = create_app(store=store, provider=provider, secret=SECRET)
    headers = {"x-seolgye-backend-secret": SECRET, "x-seolgye-admin": "1"}
    with TestClient(app, client=("127.0.0.1", 54321), headers=headers) as client:
        assert client.get("/api/problems").status_code == 401
        setup = client.post("/api/auth/setup", json={"username": "catalog_admin", "password": "catalog-test-password"})
        assert setup.status_code == 200
        owner_id = setup.json()["user"]["id"]
        public = client.get("/api/problems").json()
        assert len(public["problems"]) == 15 and len(public["sets"]) == 7
        assert "clarifications" not in json.dumps(public)
        for index, problem in enumerate(public["problems"]):
            if index and index % 10 == 0:
                with sqlite3.connect(store.path) as db:
                    db.execute("UPDATE daily_usage SET count=0 WHERE owner_day LIKE ?", (f"{owner_id}:%",))
            created = client.post("/api/interviews", json={"problemId": problem["id"], "requestId": str(uuid4())})
            assert created.status_code == 201, created.text
            session = created.json()
            assert session["problem"] == problem
            assert problem["prompt"] in session["turns"][0]["text"]
            answered = client.post(f"/api/interviews/{session['id']}", json={"action": "answer", "requestId": str(uuid4()), "version": session["version"], "text": "기능 요구사항과 예상 트래픽을 확인하겠습니다."})
            assert answered.status_code == 200
            assert answered.json()["job"]["status"] == "running"
            assert problem["prompt"] in provider.submissions[-1].payload["instructions"]
        repository = SQLiteProblemRepository(store.path)
        changed = load_seeds()
        old = deepcopy(changed.public[-1])
        changed.public[-1].update(version="2.0.0", title="DB에서 갱신된 문제")
        changed.private[-1]["problem_version"] = "2.0.0"
        repository.synchronize(changed)
        assert client.get("/api/problems").json()["problems"][-1]["title"] == "DB에서 갱신된 문제"
        assert client.get(f"/api/interviews/{session['id']}").json()["problem"] == old
        # FastAPI overrides replace the service at the boundary, without swapping global state.
        class FakeCatalog:
            def catalog(self):
                return {"problems": [], "sets": []}
        app.dependency_overrides[get_problem_service] = lambda: FakeCatalog()
        assert client.get("/api/problems").json() == {"problems": [], "sets": []}
