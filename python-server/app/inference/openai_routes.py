"""POST /v1/chat/completions — native OpenAI Chat Completions, backed only by OpenAI.

No protocol translation: the request body is the OpenAI payload, the upstream
call is OpenAI, and the SSE chunks are OpenAI's native ``data: {json}`` shape.
Codex CLI speaks this endpoint natively.

Cross-family defence: ``claude`` models are rejected. The endpoint never routes
to Anthropic — that is what ``/v1/messages`` is for.
"""
from __future__ import annotations

import time
from typing import Any

from fastapi import APIRouter, Depends, HTTPException, Query, Request, status
from fastapi.responses import StreamingResponse
from sqlalchemy.ext.asyncio import AsyncSession

from ..auth.dependencies import current_principal
from ..config import settings
from ..db import SessionLocal, get_session
from ..quota.service import check_quota, record_usage
from .augment_hook import augment_system
from .openai_provider import openai_provider
from .service import record_inference
from .sse import DONE, frame

router = APIRouter(prefix="/v1/chat/completions", tags=["inference-openai"])


def _extract_max_tokens(body: dict) -> int | None:
    """OpenAI uses ``max_completion_tokens`` (newer) or ``max_tokens`` (legacy)."""
    return body.get("max_completion_tokens") or body.get("max_tokens")


def _augment_messages_system(
    messages: list[dict], augmented: str
) -> list[dict]:
    """Replace the first system message's content, or prepend one if absent."""
    out = list(messages)
    for i, m in enumerate(out):
        if isinstance(m, dict) and m.get("role") == "system":
            out[i] = {**m, "content": augmented}
            return out
    return [{"role": "system", "content": augmented}, *out]


def _system_text(messages: list[dict]) -> str:
    for m in messages:
        if isinstance(m, dict) and m.get("role") == "system":
            c = m.get("content")
            if isinstance(c, str):
                return c
            if isinstance(c, list):  # OpenAI multi-part system content
                return "".join(p.get("text", "") for p in c if isinstance(p, dict))
    return ""


def _extract_text(response_body: dict) -> str:
    choices = response_body.get("choices") or []
    if choices:
        msg = choices[0].get("message") or {}
        return msg.get("content") or ""
    return ""


def _light_request(body: dict) -> dict:
    return {
        "messages": body.get("messages", []),
        "model": body.get("model"),
        "max_tokens": _extract_max_tokens(body),
    }


def _light_response(text: str, usage: dict) -> dict:
    return {"text": text, "usage": usage}


async def _meter_and_log(
    user_id: int,
    model: str,
    prompt_tokens: int,
    completion_tokens: int,
    latency_ms: int,
    req_status: str,
    request_body: dict,
    response_view: dict,
) -> None:
    """Record real usage + log in a fresh session (see anthropic_routes)."""
    total = prompt_tokens + completion_tokens
    async with SessionLocal() as s:
        if req_status == "success" and total > 0:
            await record_usage(s, user_id, model, total)
        await record_inference(
            s,
            user_id=user_id,
            model=model,
            provider="openai",
            prompt_tokens=prompt_tokens,
            completion_tokens=completion_tokens,
            latency_ms=latency_ms,
            status=req_status,
            request=_light_request(request_body),
            response=response_view,
        )


@router.post("")
async def openai_chat_completions(
    request: Request,
    augment: bool = Query(default=False),
    tag: str | None = Query(default=None),
    user_id: int = Depends(current_principal),
    db: AsyncSession = Depends(get_session),
):
    body = await request.json()

    # Cross-family defence: this endpoint serves OpenAI only.
    model = body.get("model") or settings.openai_default_model
    if model.startswith("claude"):
        raise HTTPException(
            status.HTTP_400_BAD_REQUEST,
            detail={
                "type": "model_family_mismatch",
                "message": "/v1/chat/completions serves OpenAI models only",
                "model": model,
            },
        )
    body["model"] = model

    # Prompt augmentation: rewrite the system message in the messages array.
    if augment or tag is not None:
        base = _system_text(body.get("messages", []))
        augmented = await augment_system(db, user_id, base, True, tag)
        body["messages"] = _augment_messages_system(body.get("messages", []), augmented)

    # Pre-request quota gate; declared max_tokens defaults to the cap (None -> cap).
    await check_quota(db, user_id, model, _extract_max_tokens(body))
    await db.commit()

    # Force usage reporting on stream so we get real tokens for metering.
    if body.get("stream", False):
        body.setdefault("stream_options", {})["include_usage"] = True
        return StreamingResponse(
            _stream_openai(user_id, model, body),
            media_type="text/event-stream",
        )

    started = time.monotonic()
    response_body: dict[str, Any] = {}
    req_status = "success"
    try:
        resp = await openai_provider.create(body)
        response_body = resp.model_dump()
    except Exception:
        req_status = "error"
        raise
    finally:
        latency_ms = int((time.monotonic() - started) * 1000)
        usage = response_body.get("usage", {}) if req_status == "success" else {}
        prompt_tokens = usage.get("prompt_tokens", 0) or 0
        completion_tokens = usage.get("completion_tokens", 0) or 0
        text = _extract_text(response_body) if req_status == "success" else ""
        await _meter_and_log(
            user_id,
            model,
            prompt_tokens,
            completion_tokens,
            latency_ms,
            req_status,
            body,
            _light_response(text, usage),
        )
    return response_body


async def _stream_openai(user_id: int, model: str, body: dict):
    """Re-emit OpenAI stream chunks natively; meter in ``finally``.

    OpenAI's SSE wire shape is a bare ``data: {json}\\n\\n`` per chunk (no
    ``event:`` line) terminated by ``data: [DONE]``. ``stream.close()`` in the
    ``finally`` closes the upstream on client disconnect (risk #1 in the plan).
    """
    started = time.monotonic()
    prompt_tokens = 0
    completion_tokens = 0
    text_parts: list[str] = []
    req_status = "success"
    stream = None
    try:
        stream = await openai_provider.client.chat.completions.create(**body)
        async for chunk in stream:
            chunk_dict = chunk.model_dump()
            # Usage (when present) arrives in the final chunk thanks to include_usage.
            usage = chunk_dict.get("usage")
            if usage:
                prompt_tokens = usage.get("prompt_tokens", 0) or prompt_tokens
                completion_tokens = usage.get("completion_tokens", 0) or completion_tokens
            choices = chunk_dict.get("choices") or []
            if choices:
                delta = choices[0].get("delta") or {}
                txt = delta.get("content") or ""
                if txt:
                    text_parts.append(txt)
            yield frame(chunk_dict)
        yield DONE
    except Exception:
        req_status = "error"
        raise
    finally:
        if stream is not None:
            try:
                await stream.close()
            except Exception:
                pass
        latency_ms = int((time.monotonic() - started) * 1000)
        usage = {"prompt_tokens": prompt_tokens, "completion_tokens": completion_tokens}
        await _meter_and_log(
            user_id,
            model,
            prompt_tokens,
            completion_tokens,
            latency_ms,
            req_status,
            body,
            _light_response("".join(text_parts), usage),
        )
