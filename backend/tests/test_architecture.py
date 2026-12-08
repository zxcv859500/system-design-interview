"""Enforce feature boundaries without importing application code or user storage."""
import ast
from importlib.util import resolve_name
from pathlib import Path

import pytest


BACKEND = Path(__file__).resolve().parents[1]
MODULE_ROOT = BACKEND / "modules"
REQUIRED_MODULES = {"accounts", "interviews", "models", "problems"}
LEGACY_LAYERS = ("api", "domain", "services", "repositories", "adapters")
PURE_CORE = {"errors", "json", "validation"}
USE_CASE_FILES = {"service.py", "jobs.py", "requests.py"}
DOMAIN_IO = {"fastapi", "starlette", "httpx", "sqlite3", "pathlib", "io"}
SERVICE_IO = {"fastapi", "starlette", "httpx", "sqlite3"}


def _tree(path, source=None):
    return ast.parse(path.read_text(encoding="utf-8") if source is None else source)


def _local_module_exists(module):
    if not module.startswith("backend."):
        return False
    target = BACKEND.joinpath(*module.split(".")[1:])
    return target.with_suffix(".py").is_file() or (target / "__init__.py").is_file()


def imports(path, source=None):
    """Resolve aliases, relative imports, and imported child modules statically."""
    package = ".".join(("backend", *path.relative_to(BACKEND).parts[:-1]))
    for node in ast.walk(_tree(path, source)):
        if isinstance(node, ast.Import):
            for alias in node.names:
                yield node.lineno, alias.name
        elif isinstance(node, ast.ImportFrom):
            module = node.module or ""
            if node.level:
                module = resolve_name("." * node.level + module, package)
            dependencies = set()
            for alias in node.names:
                child = f"{module}.{alias.name}"
                # A symbol import depends on its defining module; importing a
                # package's child must be checked at the child's actual layer.
                dependencies.add(child if _local_module_exists(child) else module)
            for dependency in sorted(dependencies):
                yield node.lineno, dependency


def _feature_dependency(dependency):
    parts = dependency.split(".")
    if parts[:2] == ["backend", "modules"] and len(parts) >= 3:
        return parts[2], parts[3] if len(parts) >= 4 else None
    return None


def _is_domain(relative):
    return relative.name == "ports.py" or relative.parts[2] in {"domain", "domain.py"}


def _import_violation(relative, dependency):
    root = dependency.split(".")[0]
    target = _feature_dependency(dependency)
    if relative.parts[0] == "core":
        if dependency == "backend.modules" or dependency.startswith("backend.modules."):
            return "core must not depend on feature modules"
        return None
    if relative.parts[0] != "modules" or len(relative.parts) < 3:
        return None
    owner = relative.parts[1]
    if dependency in {"backend.app", "backend.main"} or dependency.startswith(("backend.app.", "backend.main.")):
        return "feature modules must not import the composition root"
    if owner == "models" and target and target[0] != "models":
        return "model transports must remain independent of consuming features"
    if _is_domain(relative):
        if root in DOMAIN_IO:
            return "domain and ports must not import frameworks, transports, or file I/O"
        if target and target[1] not in {"domain", "ports"}:
            return "domain and ports may depend only on feature domain/port contracts"
        if dependency.startswith("backend.core.") and dependency.split(".")[2] not in PURE_CORE:
            return "domain and ports may use only pure core utilities"
    if relative.name in USE_CASE_FILES:
        if root in SERVICE_IO or dependency.startswith("backend.core.http"):
            return "use cases must not depend on HTTP or database transports"
        if target:
            feature, layer = target
            if feature != owner and layer not in {"domain", "ports"}:
                return "cross-feature use cases must depend on domain/port contracts"
            if feature == owner and layer not in {"domain", "ports", "service", "jobs", "requests"}:
                return "use cases must not import routers, dependency accessors, or concrete infrastructure"
    if relative.name == "router.py" and target and target[1] in {"repository", "repositories", "adapters"}:
        return "routers must invoke services rather than concrete persistence or transports"
    return None


def _attribute_path(node):
    if isinstance(node, ast.Name):
        return [node.id]
    if isinstance(node, ast.Attribute):
        return [*_attribute_path(node.value), node.attr]
    return []


def violations(path, source=None):
    relative = path.relative_to(BACKEND)
    found = []
    for line, dependency in imports(path, source):
        reason = _import_violation(relative, dependency)
        if reason:
            found.append(f"{relative}:{line}: {reason}: {dependency}")
    if relative.parts[0] == "modules" and relative.name != "dependencies.py":
        for node in ast.walk(_tree(path, source)):
            if isinstance(node, ast.Attribute) and _attribute_path(node)[-2:] == ["app", "state"]:
                found.append(f"{relative}:{node.lineno}: app.state access belongs in dependencies.py")
    return found


def test_every_feature_has_nonempty_router_service_and_ports():
    features = {path.name: path for path in MODULE_ROOT.iterdir()
                if path.is_dir() and not path.name.startswith(("_", "."))}
    assert REQUIRED_MODULES <= features.keys(), "A required feature module was removed"
    for name, directory in features.items():
        for filename in ("router.py", "service.py", "ports.py"):
            path = directory / filename
            assert path.is_file(), f"{name} is missing {filename}"
            assert any(not (isinstance(node, ast.Expr) and isinstance(node.value, ast.Constant))
                       for node in _tree(path).body), f"{name}/{filename} must contain code"


@pytest.mark.parametrize("area", ["core", *sorted(REQUIRED_MODULES)])
def test_dependencies_respect_feature_boundaries(area):
    directory = BACKEND / "core" if area == "core" else MODULE_ROOT / area
    paths = sorted(directory.rglob("*.py"))
    assert paths, f"No source files inspected in {directory}"
    found = [violation for path in paths for violation in violations(path)]
    assert not found, "\n".join(found)


def test_new_features_are_also_checked():
    paths = sorted(MODULE_ROOT.rglob("*.py"))
    assert paths, "The module boundary check must never pass without inspecting source"
    found = [violation for path in paths for violation in violations(path)]
    assert not found, "\n".join(found)


def test_old_layer_sources_and_imports_are_gone():
    remnants = [str(path.relative_to(BACKEND)) for layer in LEGACY_LAYERS
                for path in (BACKEND / layer).rglob("*.py")]
    assert not remnants, "Legacy layer source remains: " + ", ".join(remnants)
    old_prefixes = tuple(f"backend.{layer}" for layer in LEGACY_LAYERS)
    paths = [*BACKEND.glob("*.py"), *(BACKEND / "core").rglob("*.py"), *MODULE_ROOT.rglob("*.py")]
    assert paths
    stale = [f"{path.relative_to(BACKEND)}:{line}: {dependency}" for path in paths for line, dependency in imports(path)
             if any(dependency == prefix or dependency.startswith(prefix + ".") for prefix in old_prefixes)]
    assert not stale, "\n".join(stale)


@pytest.mark.parametrize(("path", "source"), [
    ("core/json.py", "from backend.modules.models import ports"),
    ("modules/models/domain.py", "from pathlib import Path as FilePath"),
    ("modules/models/ports.py", "import io as file_io"),
    ("modules/interviews/domain/prompts.py", "from .. import repository"),
    ("modules/interviews/service.py", "from . import repository"),
    ("modules/interviews/jobs.py", "from backend.modules.models import service as models"),
    ("modules/interviews/requests.py", "from httpx import AsyncClient as Client"),
    ("modules/models/router.py", "from . import adapters"),
    ("modules/models/router.py", "from backend import app"),
    ("modules/models/router.py", "def route(req):\n    return req.app.state.models"),
    ("modules/models/adapters/providers.py", "from backend.modules.problems import ports"),
])
def test_boundary_checker_detects_dependency_regressions(path, source):
    assert violations(BACKEND / path, source), f"Missed forbidden dependency: {source}"


@pytest.mark.parametrize(("path", "source"), [
    ("modules/interviews/service.py", "from backend.modules.models import ports\nfrom . import requests"),
    ("modules/interviews/domain/prompts.py", "from . import context\nfrom backend.core import json"),
    ("modules/models/ports.py", "from dataclasses import dataclass\nfrom typing import Protocol"),
    ("modules/models/dependencies.py", "def get_service(request):\n    return request.app.state.models"),
])
def test_boundary_checker_allows_contracts_and_dependency_accessors(path, source):
    assert violations(BACKEND / path, source) == []
