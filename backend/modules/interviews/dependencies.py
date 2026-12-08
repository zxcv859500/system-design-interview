from fastapi import Request
from .service import InterviewService


def get_interview_service(request: Request) -> InterviewService:
    return request.app.state.interviews
