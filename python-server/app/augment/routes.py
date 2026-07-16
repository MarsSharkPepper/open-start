"""Dataset routes: upload examples, list, and replay from inference logs into a
new dataset (the data flywheel — curate your own traffic into augmentation data).
"""
from __future__ import annotations

from fastapi import APIRouter, Depends
from pydantic import BaseModel, ConfigDict
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from ..auth.dependencies import current_principal
from ..db import get_session
from ..inference.models import InferenceLog
from .models import Dataset, DatasetRow

router = APIRouter(prefix="/v1/datasets", tags=["datasets"])


class RowIn(BaseModel):
    input: str
    output: str


class DatasetCreateIn(BaseModel):
    name: str
    tag: str | None = None
    rows: list[RowIn]


class ReplayIn(BaseModel):
    name: str
    tag: str | None = None
    model: str | None = None
    limit: int = 200


class DatasetOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: int
    name: str
    tag: str | None
    row_count: int


async def _make_dataset(
    db: AsyncSession, user_id: int, name: str, tag: str | None, rows: list[RowIn]
) -> Dataset:
    ds = Dataset(user_id=user_id, name=name, tag=tag, format="messages", row_count=len(rows))
    db.add(ds)
    await db.flush()  # populate ds.id
    for i, r in enumerate(rows):
        db.add(DatasetRow(dataset_id=ds.id, idx=i, content={"input": r.input, "output": r.output}))
    return ds


@router.post("", response_model=DatasetOut, status_code=201)
async def create_dataset(
    body: DatasetCreateIn,
    user_id: int = Depends(current_principal),
    db: AsyncSession = Depends(get_session),
) -> Dataset:
    ds = await _make_dataset(db, user_id, body.name, body.tag, body.rows)
    await db.commit()
    await db.refresh(ds)
    return ds


@router.get("", response_model=list[DatasetOut])
async def list_datasets(
    user_id: int = Depends(current_principal),
    db: AsyncSession = Depends(get_session),
) -> list[Dataset]:
    res = await db.execute(
        select(Dataset).where(Dataset.user_id == user_id).order_by(Dataset.created_at.desc())
    )
    return list(res.scalars().all())


@router.post("/replay", response_model=DatasetOut, status_code=201)
async def replay_from_logs(
    body: ReplayIn,
    user_id: int = Depends(current_principal),
    db: AsyncSession = Depends(get_session),
) -> Dataset:
    """Reshape recent successful inference logs into a dataset of input/output rows."""
    stmt = select(InferenceLog).where(
        InferenceLog.user_id == user_id, InferenceLog.status == "success"
    )
    if body.model is not None:
        stmt = stmt.where(InferenceLog.model == body.model)
    stmt = stmt.order_by(InferenceLog.created_at.desc()).limit(body.limit)

    logs = (await db.execute(stmt)).scalars().all()
    rows: list[RowIn] = []
    for log in logs:
        req = log.request or {}
        messages = req.get("messages") or []
        user_msg = next(
            (m.get("content") for m in reversed(messages) if m.get("role") == "user"), None
        )
        resp = log.response or {}
        out = resp.get("text") or resp.get("content")
        if user_msg and out:
            rows.append(RowIn(input=str(user_msg), output=str(out)))

    ds = await _make_dataset(db, user_id, body.name, body.tag, rows)
    await db.commit()
    await db.refresh(ds)
    return ds
