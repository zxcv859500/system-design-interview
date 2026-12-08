"""Load and validate editable JSON sources before one atomic catalog synchronization."""
from dataclasses import dataclass
import json
from pathlib import Path
import re
from backend.core.paths import DATA_DIRECTORY

PUBLIC_FIELDS = {"id", "version", "title", "level", "duration_minutes", "summary", "prompt", "scope", "deliverables", "tags"}


@dataclass(frozen=True)
class ProblemSeeds:
    public: list[dict]
    private: list[dict]
    sets: list[dict]


def validate_seeds(seeds: ProblemSeeds) -> ProblemSeeds:
    public, private = {}, {}
    for problem in seeds.public:
        if not isinstance(problem, dict) or set(problem) != PUBLIC_FIELDS:
            raise ValueError("Public problems must contain only the documented public fields")
        identifier = problem.get("id")
        if not isinstance(identifier, str) or not re.fullmatch(r"[a-z0-9]+(?:-[a-z0-9]+)*", identifier) or identifier in public:
            raise ValueError("Problem IDs must be unique slugs")
        if not isinstance(problem.get("version"), str) or not problem["version"]:
            raise ValueError("Every problem needs a version")
        if problem.get("level") not in ("beginner", "intermediate", "advanced"):
            raise ValueError("Unknown problem difficulty")
        if any(not isinstance(problem.get(key), str) or not problem[key].strip() for key in ("title", "summary", "prompt")):
            raise ValueError("Public problem text is required")
        if any(not isinstance(problem.get(key), list) or not problem[key] or any(not isinstance(v, str) for v in problem[key]) for key in ("scope", "deliverables", "tags")):
            raise ValueError("Problem scope, deliverables and tags are required")
        if type(problem["duration_minutes"]) is not int or problem["duration_minutes"] != 60:
            raise ValueError("The current interview lifecycle supports 60 minute problems")
        public[identifier] = problem
    for problem in seeds.private:
        identifier = problem.get("problem_id")
        if identifier not in public or identifier in private or problem.get("problem_version") != public[identifier]["version"]:
            raise ValueError("Public and private problem versions must match one-to-one")
        if not isinstance(problem.get("clarifications"), list) or not problem["clarifications"]:
            raise ValueError("Private interview conditions are required")
        private[identifier] = problem
    if not public or public.keys() != private.keys():
        raise ValueError("Every problem needs its private interviewer seed")
    identifiers = set()
    for collection in seeds.sets:
        identifier = collection.get("id")
        members = collection.get("problem_ids")
        if not isinstance(identifier, str) or not re.fullmatch(r"[a-z0-9]+(?:-[a-z0-9]+)*", identifier) or identifier in identifiers:
            raise ValueError("Problem set IDs must be unique slugs")
        if any(not isinstance(collection.get(key), str) or not collection[key].strip() for key in ("title", "description")):
            raise ValueError("Problem set title and description are required")
        if not isinstance(members, list) or not members or any(not isinstance(v, str) or v not in public for v in members) or len(set(members)) != len(members):
            raise ValueError("Problem set members must reference unique public problems")
        identifiers.add(identifier)
    return seeds


def load_seeds(directory: Path = DATA_DIRECTORY) -> ProblemSeeds:
    def read(filename, field):
        data = json.loads((directory / filename).read_text(encoding="utf-8"))
        if not isinstance(data.get(field), list):
            raise ValueError(f"Invalid seed collection: {filename}")
        return data[field]
    return validate_seeds(ProblemSeeds(read("problems.public.json", "problems"),
                                      read("problems.server.json", "problems"),
                                      read("problem-sets.public.json", "sets")))
