"""POST /v1/messages — native Anthropic Messages API, backed only by Anthropic.

No protocol translation: the request body is the Anthropic payload, the upstream
call is Anthropic, and the SSE events are Anthropic's native event shapes. The
gateway's value here is auth + quota + metering + prompt augmentation, *not*
translation. Claude Code speaks this endpoint natively.

Cross-family defence: a model that does not start with ``claude`` is rejected.
The endpoint never routes to OpenAI — that is what ``/v1/chat/completions`` is
for. This is deliberate: each native protocol maps to its own native provider,
so no fields are lost to translation.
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
from .anthropic_provider import anthropic_provider
from .augment_hook import augment_system
from .service import record_inference
from .sse import DONE, frame

router = APIRouter(prefix="/v1/messages", tags=["inference-anthropic"])


def _extract_system(system: Any) -> str:
    """Anthropic ``system`` may be a string or a list of content blocks."""
    if system is None:
        return ""
    if isinstance(system, str):
        return system
    if isinstance(system, list):
        parts = [
            b.get("text", "")
            for b in system
            if isinstance(b, dict) and b.get("type") == "text"
        ]
        return "\n".join(p for p in parts if p)
    return ""


def _extract_text(response_body: dict) -> str:
    """Pull the assistant text out of a non-stream Anthropic response."""
    content = response_body.get("content") or []
    if isinstance(content, list):
        parts = [b.get("text", "") for b in content if isinstance(b, dict) and b.get("type") == "text"]
        return "".join(p for p in parts if p)
    return ""


def _light_request(body: dict) -> dict:
    return {
        "messages": body.get("messages", []),
        "model": body.get("model"),
        "max_tokens": body.get("max_tokens"),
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
    """Record real usage + inference log in a fresh session.

    Uses a *new* session (not the request-scoped one) so metering is committed
    even if the client disconnects mid-stream — the generator's ``finally``
    block is the only hook we get on disconnect, and it must not depend on the
    now-closed request session.
    """
    total = prompt_tokens + completion_tokens
    async with SessionLocal() as s:
        if req_status == "success" and total > 0:
            await record_usage(s, user_id, model, total)
        await record_inference(
            s,
            user_id=user_id,
            model=model,
            provider="anthropic",
            prompt_tokens=prompt_tokens,
            completion_tokens=completion_tokens,
            latency_ms=latency_ms,
            status=req_status,
            request=_light_request(request_body),
            response=response_view,
        )


@router.post("")
async def anthropic_messages(
    request: Request,
    augment: bool = Query(default=False),
    tag: str | None = Query(default=None),
    user_id: int = Depends(current_principal),
    db: AsyncSession = Depends(get_session),
):
    body = await request.json()

    # Cross-family defence: this endpoint serves Claude only.
    model = body.get("model") or settings.anthropic_default_model
    if not model.startswith("claude"):
        raise HTTPException(
            status.HTTP_400_BAD_REQUEST,
            detail={
                "type": "model_family_mismatch",
                "message": "/v1/messages serves Anthropic (claude-*) models only",
                "model": model,
            },
        )
    body["model"] = model

    # Anthropic requires max_tokens on every request — and we need it for quota.
    req_max_tokens = body.get("max_tokens")
    if req_max_tokens is None:
        raise HTTPException(
            status.HTTP_400_BAD_REQUEST,
            detail={"type": "missing_field", "message": "max_tokens is required"},
        )

    # Prompt augmentation: prepend top-N dataset examples to the system message.
    if augment or tag is not None:
        base_system = _extract_system(body.get("system"))
        body["system"] = await augment_system(db, user_id, base_system, True, tag)

    # Pre-request quota gate, then release the read transaction before the
    # (potentially long) upstream call — avoids idle-in-transaction blocking.
    await check_quota(db, user_id, model, req_max_tokens)
    await db.commit()

    if body.get("stream", False):
        # ``client.messages.stream(**body)`` is itself the streaming entrypoint
        # and does not accept a ``stream`` kwarg — strip it before forwarding.
        stream_body = {k: v for k, v in body.items() if k != "stream"}
        return StreamingResponse(
            _stream_anthropic(user_id, model, stream_body),
            media_type="text/event-stream",
        )

    started = time.monotonic()
    response_body: dict[str, Any] = {}
    req_status = "success"
    try:
        resp = await anthropic_provider.create(body)
        response_body = resp.model_dump()
    except Exception:
        req_status = "error"
        raise
    finally:
        latency_ms = int((time.monotonic() - started) * 1000)
        usage = response_body.get("usage", {}) if req_status == "success" else {}
        prompt_tokens = usage.get("input_tokens", 0) or 0
        completion_tokens = usage.get("output_tokens", 0) or 0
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


async def _stream_anthropic(user_id: int, model: str, body: dict):
    """Re-emit Anthropic stream events natively; meter in ``finally``.

    Uses ``async with client.messages.stream(...)`` so the upstream stream is
    closed on client disconnect (CancelledError propagates and the context
    manager tears it down — risk #1 in the plan).
    """
    started = time.monotonic()
    prompt_tokens = 0
    completion_tokens = 0
    text_parts: list[str] = []
    req_status = "success"
    try:
        async with anthropic_provider.client.messages.stream(**body) as stream:
            async for event in stream:
                etype = getattr(event, "type", None)
                if etype == "message_start":
                    msg = getattr(event, "message", None)
                    usage = getattr(msg, "usage", None) if msg is not None else None
                    if usage is not None:
                        prompt_tokens = usage.input_tokens or 0
                elif etype == "message_delta":
                    usage = getattr(event, "usage", None)
                    if usage is not None and usage.output_tokens is not None:
                        completion_tokens = usage.output_tokens
                elif etype == "content_block_delta":
                    delta = getattr(event, "delta", None)
                    if getattr(delta, "type", None) == "text_delta":
                        txt = getattr(delta, "text", "") or ""
                        if txt:
                            text_parts.append(txt)
                # Re-emit in Anthropic's native SSE shape: event line + data line.
                yield frame(event.model_dump(), event=etype)
        yield DONE
    except Exception:
        req_status = "error"
        raise
    finally:
        latency_ms = int((time.monotonic() - started) * 1000)
        usage = {"input_tokens": prompt_tokens, "output_tokens": completion_tokens}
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
