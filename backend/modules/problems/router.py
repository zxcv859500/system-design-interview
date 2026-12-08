from typing import Annotated
from fastapi import APIRouter, Depends
from backend.core.http import current_user, response
from .dependencies import get_problem_service
from .service import ProblemService

router = APIRouter(prefix="/api/problems", tags=["problems"])


@router.get("")
async def problems(user: Annotated[dict, Depends(current_user)], service: Annotated[ProblemService, Depends(get_problem_service)]):
    return response(service.catalog())
