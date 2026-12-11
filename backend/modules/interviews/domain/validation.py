"""Interview command and workspace validation, independent of storage and HTTP."""
import re
from typing import Any
from backend.core.errors import DomainError
from backend.core.json import js_stringify, js_trim, parse_json, utf16_len
from backend.core.validation import MAX_SAFE_INTEGER, invalid, validate_object, validate_string, validate_number, validate_list
from backend.modules.models.domain import validate_model

UUID_PATTERN = re.compile(r"[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}\Z")

ELEMENT_PATTERN = re.compile(r"[A-Za-z0-9_-]+\Z")

def _element_id(value: Any) -> str:
    value = validate_string(value, 80, 1)
    if not ELEMENT_PATTERN.fullmatch(value):
        invalid()
    return value

def _request_id(value: Any) -> str:
    value = validate_string(value, 36, 36)
    if not UUID_PATTERN.fullmatch(value):
        invalid()
    return value

def validate_create(value: Any) -> dict:
    value = validate_object(value, {"problemId", "requestId"}, {"model", "timeMode"})
    if not re.fullmatch(r"[a-z0-9]+(?:-[a-z0-9]+)*", validate_string(value["problemId"], 80, 1)):
        invalid()
    time_mode = value.get("timeMode", "timed")
    if time_mode not in ("timed", "unlimited"):
        invalid()
    result = {"problemId": value["problemId"], "requestId": _request_id(value["requestId"]), "timeMode": time_mode}
    if "model" in value:
        result["model"] = validate_model(value["model"])
    return result

def validate_workspace(value: Any) -> dict:
    value = validate_object(value, {"notes", "api", "data", "nodes", "edges"}, {"drawing"})
    result = {key: validate_string(value[key], 12_000) for key in ("notes", "api", "data")}
    if "drawing" in value:
        drawing = validate_string(value["drawing"], 120_000)
        try:
            scene = parse_json(drawing)
        except (ValueError, RecursionError):
            invalid()
        if (type(scene) is not dict or type(scene.get("elements")) is not list
                or len(scene["elements"]) > 500 or any(type(element) is not dict for element in scene["elements"])
                or type(scene.get("files", {})) is not dict or len(scene.get("files", {})) > 10):
            invalid()
        result["drawing"] = drawing
    nodes, edges = [], []
    for node in validate_list(value["nodes"], 40):
        node = validate_object(node, {"id", "position", "data"}, {"type"})
        position = validate_object(node["position"], {"x", "y"})
        data = validate_object(node["data"], {"label", "description"})
        item = {"id": _element_id(node["id"]), "position": {key: validate_number(position[key], -1_000_000, 1_000_000) for key in ("x", "y")}, "data": {"label": validate_string(data["label"], 100), "description": validate_string(data["description"], 1_000)}}
        if "type" in node:
            item["type"] = validate_string(node["type"], 40, 1)
        nodes.append(item)
    for edge in validate_list(value["edges"], 80):
        edge = validate_object(edge, {"id", "source", "target"}, {"label"})
        item = {key: _element_id(edge[key]) for key in ("id", "source", "target")}
        if "label" in edge:
            item["label"] = validate_string(edge["label"], 100)
        edges.append(item)
    node_ids = {node["id"] for node in nodes}
    all_ids = [item["id"] for item in nodes + edges]
    if len(set(all_ids)) != len(all_ids) or any(edge["source"] not in node_ids or edge["target"] not in node_ids for edge in edges):
        invalid()
    return {**result, "nodes": nodes, "edges": edges}

def validate_mutation(value: Any) -> dict:
    if type(value) is not dict or type(value.get("action")) is not str:
        invalid()
    action = value["action"]
    required = {"requestId", "version", "action"}
    optional = set()
    if action == "save":
        required.add("document")
    elif action == "answer":
        required.add("text")
        optional.add("document")
    elif action in ("phase", "phase_review", "substep", "implemented_review", "finish"):
        optional.add("document")
    elif action != "retry":
        invalid()
    value = validate_object(value, required, optional)
    result = {"requestId": _request_id(value["requestId"]), "version": validate_number(value["version"], 0, MAX_SAFE_INTEGER, integer=True), "action": action}
    if action == "answer":
        result["text"] = validate_string(value["text"], 8_000, 1, trim=True)
    if "document" in value:
        result["document"] = validate_workspace(value["document"])
    return result
