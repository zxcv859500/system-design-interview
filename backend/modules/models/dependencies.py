"""HTTP dependency accessors for the model module."""
from fastapi import Request
from .service import ModelService


def get_model_service(request: Request) -> ModelService:
    return request.app.state.models
