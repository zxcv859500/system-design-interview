"""Uvicorn entry point. All HTTP wiring lives in app."""
from backend.app import create_app

app = create_app()
