"""Inference tests: native Anthropic + OpenAI passthrough via respx mocks.

Asserts each endpoint:
- rejects cross-family models (no cross-routing),
- returns the provider's native JSON / SSE shape unchanged,
- records real usage to inference_logs and usage_ledger.
"""
from __future__ import annotations

import json

import pytest
import respx
from httpx import AsyncClient, Response
from sqlalchemy import select

from conftest import MOCK_ANTHROPIC_URL, MOCK_OPENAI_URL
from app.db import SessionLocal
from app.inference.models import InferenceLog
from app.quota.models import UsageLedger

pytestmark = pytest.mark.asyncio

# ---- Anthropic (POST /v1/messages) -----------------------------------------

_ANTHROPIC_USAGE = {"input_tokens": 12, "output_tokens": 7}
_ANTHROPIC_RESPONSE = {
    "id": "msg_test",
    "type": "message",
    "role": "assistant",
    "content": [{"type": "text", "text": "hello world"}],
    "model": "claude-3-5-haiku-latest",
    "stop_reason": "end_turn",
    "stop_sequence": None,
    "usage": _ANTHROPIC_USAGE,
}


@respx.mock
async def test_anthropic_nonstream_passthrough_and_metering(
    auth_client: AsyncClient, auth_user_id: int
) -> None:
    route = respx.post(MOCK_ANTHROPIC_URL).mock(
        return_value=Response(200, json=_ANTHROPIC_RESPONSE)
    )

    r = await auth_client.post(
        "/v1/messages",
        json={
            "model": "claude-3-5-haiku-latest",
            "max_tokens": 100,
            "messages": [{"role": "user", "content": "hi"}],
        },
    )

    assert r.status_code == 200
    body = r.json()
    # Native Anthropic shape returned unchanged.
    assert body["content"][0]["text"] == "hello world"
    # Usage: SDK enriches with null defaults; only assert on the fields we set.
    assert body["usage"]["input_tokens"] == 12
    assert body["usage"]["output_tokens"] == 7
    assert route.called

    # Real usage was recorded to inference_logs + usage_ledger.
    async with SessionLocal() as s:
        log = await s.scalar(select(InferenceLog).where(InferenceLog.user_id == auth_user_id))
        assert log is not None
        assert log.provider == "anthropic"
        assert log.prompt_tokens == 12
        assert log.completion_tokens == 7
        assert log.status == "success"

        ledger = await s.scalar(
            select(UsageLedger).where(
                UsageLedger.user_id == auth_user_id,
                UsageLedger.model == "claude-3-5-haiku-latest",
            )
        )
        assert ledger is not None
        assert ledger.token_count == 19


async def test_anthropic_rejects_openai_model(auth_client: AsyncClient) -> None:
    """Cross-family defence: GPT models must not route through /v1/messages."""
    r = await auth_client.post(
        "/v1/messages",
        json={
            "model": "gpt-4o-mini",
            "max_tokens": 100,
            "messages": [{"role": "user", "content": "hi"}],
        },
    )
    assert r.status_code == 400
    assert r.json()["detail"]["type"] == "model_family_mismatch"


def _anthropic_sse_bytes() -> bytes:
    """Render a minimal but spec-correct Anthropic SSE event sequence."""
    events = [
        (
            "message_start",
            {
                "type": "message_start",
                "message": {
                    "id": "msg_s",
                    "type": "message",
                    "role": "assistant",
                    "content": [],
                    "model": "claude-3-5-haiku-latest",
                    "stop_reason": None,
                    "stop_sequence": None,
                    "usage": {"input_tokens": 4, "output_tokens": 0},
                },
            },
        ),
        (
            # SDK accumulator requires content_block_start before any delta
            # that indexes into the content list.
            "content_block_start",
            {
                "type": "content_block_start",
                "index": 0,
                "content_block": {"type": "text", "text": ""},
            },
        ),
        (
            "content_block_delta",
            {
                "type": "content_block_delta",
                "index": 0,
                "delta": {"type": "text_delta", "text": "streamed reply"},
            },
        ),
        (
            "content_block_stop",
            {"type": "content_block_stop", "index": 0},
        ),
        (
            "message_delta",
            {
                "type": "message_delta",
                "delta": {"stop_reason": "end_turn", "stop_sequence": None},
                "usage": {"output_tokens": 3},
            },
        ),
        ("message_stop", {"type": "message_stop"}),
    ]
    out = []
    for etype, payload in events:
        out.append(f"event: {etype}\ndata: {json.dumps(payload)}\n\n")
    return "".join(out).encode()


@respx.mock
async def test_anthropic_stream_passthrough_and_metering(
    auth_client: AsyncClient, auth_user_id: int
) -> None:
    respx.post(MOCK_ANTHROPIC_URL).mock(
        return_value=Response(
            200,
            content=_anthropic_sse_bytes(),
            headers={"content-type": "text/event-stream"},
        )
    )

    async with auth_client.stream(
        "POST",
        "/v1/messages",
        json={
            "model": "claude-3-5-haiku-latest",
            "max_tokens": 100,
            "stream": True,
            "messages": [{"role": "user", "content": "hi"}],
        },
    ) as r:
        assert r.status_code == 200
        chunks = [line async for line in r.aiter_lines()]

    # Native Anthropic framing is preserved verbatim.
    assert any(line.startswith("event: message_start") for line in chunks)
    assert any(line.startswith("event: message_delta") for line in chunks)
    assert chunks[-2] == "data: [DONE]" or chunks[-1] == "data: [DONE]"

    # Streaming metering: input=4, output=3.
    async with SessionLocal() as s:
        ledger = await s.scalar(
            select(UsageLedger).where(
                UsageLedger.user_id == auth_user_id,
                UsageLedger.model == "claude-3-5-haiku-latest",
            )
        )
        assert ledger is not None
        assert ledger.token_count == 7


# ---- OpenAI (POST /v1/chat/completions) ------------------------------------

_OPENAI_RESPONSE = {
    "id": "chatcmpl-test",
    "object": "chat.completion",
    "created": 1,
    "model": "gpt-4o-mini",
    "choices": [
        {
            "index": 0,
            "message": {"role": "assistant", "content": "hi back"},
            "finish_reason": "stop",
        }
    ],
    "usage": {"prompt_tokens": 8, "completion_tokens": 4, "total_tokens": 12},
}


@respx.mock
async def test_openai_nonstream_passthrough_and_metering(
    auth_client: AsyncClient, auth_user_id: int
) -> None:
    route = respx.post(MOCK_OPENAI_URL).mock(
        return_value=Response(200, json=_OPENAI_RESPONSE)
    )

    r = await auth_client.post(
        "/v1/chat/completions",
        json={
            "model": "gpt-4o-mini",
            "messages": [{"role": "user", "content": "hi"}],
        },
    )

    assert r.status_code == 200
    body = r.json()
    assert body["choices"][0]["message"]["content"] == "hi back"
    assert route.called

    # Provider-side payload must include include_usage when streaming, but on
    # non-stream we pass the body through untouched.
    sent = json.loads(route.calls[0].request.content)
    assert sent["messages"][0]["content"] == "hi"

    async with SessionLocal() as s:
        log = await s.scalar(select(InferenceLog).where(InferenceLog.user_id == auth_user_id))
        assert log is not None
        assert log.provider == "openai"
        assert log.prompt_tokens == 8
        assert log.completion_tokens == 4


async def test_openai_rejects_anthropic_model(auth_client: AsyncClient) -> None:
    """Cross-family defence: claude models must not route through /v1/chat/completions."""
    r = await auth_client.post(
        "/v1/chat/completions",
        json={
            "model": "claude-3-5-haiku-latest",
            "messages": [{"role": "user", "content": "hi"}],
        },
    )
    assert r.status_code == 400
    assert r.json()["detail"]["type"] == "model_family_mismatch"


def _openai_sse_bytes() -> bytes:
    """Minimal but spec-correct OpenAI SSE chunk sequence including final usage."""
    chunks = [
        {
            "id": "chatcmpl-s",
            "object": "chat.completion.chunk",
            "created": 1,
            "model": "gpt-4o-mini",
            "choices": [{"index": 0, "delta": {"content": "streamed"}, "finish_reason": None}],
        },
        {
            "id": "chatcmpl-s",
            "object": "chat.completion.chunk",
            "created": 1,
            "model": "gpt-4o-mini",
            "choices": [{"index": 0, "delta": {}, "finish_reason": "stop"}],
            "usage": {"prompt_tokens": 5, "completion_tokens": 1, "total_tokens": 6},
        },
    ]
    return (
        "".join(f"data: {json.dumps(c)}\n\n" for c in chunks).encode()
        + b"data: [DONE]\n\n"
    )


@respx.mock
async def test_openai_stream_passthrough_and_metering(
    auth_client: AsyncClient, auth_user_id: int
) -> None:
    respx.post(MOCK_OPENAI_URL).mock(
        return_value=Response(
            200,
            content=_openai_sse_bytes(),
            headers={"content-type": "text/event-stream"},
        )
    )

    async with auth_client.stream(
        "POST",
        "/v1/chat/completions",
        json={
            "model": "gpt-4o-mini",
            "stream": True,
            "messages": [{"role": "user", "content": "hi"}],
        },
    ) as r:
        assert r.status_code == 200
        text = "".join([line async for line in r.aiter_text()])

    assert "data: " in text
    assert text.rstrip().endswith("data: [DONE]")

    async with SessionLocal() as s:
        ledger = await s.scalar(
            select(UsageLedger).where(
                UsageLedger.user_id == auth_user_id,
                UsageLedger.model == "gpt-4o-mini",
            )
        )
        assert ledger is not None
        assert ledger.token_count == 6
