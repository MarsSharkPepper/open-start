"""Augmentation tests: examples are prepended to the system message on opt-in."""
from __future__ import annotations

import json

import pytest
import respx
from httpx import AsyncClient, Response
from sqlalchemy import select

from conftest import MOCK_OPENAI_URL
from app.db import SessionLocal

pytestmark = pytest.mark.asyncio

_OPENAI_RESPONSE = {
    "id": "chatcmpl-a",
    "object": "chat.completion",
    "created": 1,
    "model": "gpt-4o-mini",
    "choices": [
        {
            "index": 0,
            "message": {"role": "assistant", "content": "ok"},
            "finish_reason": "stop",
        }
    ],
    "usage": {"prompt_tokens": 1, "completion_tokens": 1, "total_tokens": 2},
}


async def _seed_dataset(client: AsyncClient, rows: list[dict]) -> int:
    r = await client.post(
        "/v1/datasets",
        json={"name": "examples", "tag": "t1", "rows": rows},
    )
    assert r.status_code == 201, r.text
    return r.json()["id"]


@respx.mock
async def test_augment_prepends_examples_to_system_message(
    auth_client: AsyncClient,
) -> None:
    """Augment=true injects the user's top-N examples into the system message."""
    await _seed_dataset(
        auth_client,
        rows=[
            {"input": "translate hi", "output": "hola"},
            {"input": "translate bye", "output": "adios"},
        ],
    )

    route = respx.post(MOCK_OPENAI_URL).mock(
        return_value=Response(200, json=_OPENAI_RESPONSE)
    )

    r = await auth_client.post(
        "/v1/chat/completions?augment=true",
        json={
            "model": "gpt-4o-mini",
            "messages": [{"role": "user", "content": "translate hi"}],
        },
    )
    assert r.status_code == 200

    sent = json.loads(route.calls[0].request.content)
    messages = sent["messages"]
    # A new system message must be first.
    assert messages[0]["role"] == "system"
    sys_content = messages[0]["content"]
    assert "<examples>" in sys_content and "</examples>" in sys_content
    assert "hola" in sys_content and "adios" in sys_content


@respx.mock
async def test_augment_absent_without_opt_in(auth_client: AsyncClient) -> None:
    """Default behaviour: do not touch the system message."""
    await _seed_dataset(
        auth_client, rows=[{"input": "x", "output": "y"}]
    )
    route = respx.post(MOCK_OPENAI_URL).mock(
        return_value=Response(200, json=_OPENAI_RESPONSE)
    )

    await auth_client.post(
        "/v1/chat/completions",
        json={
            "model": "gpt-4o-mini",
            "messages": [{"role": "user", "content": "hi"}],
        },
    )
    sent = json.loads(route.calls[0].request.content)
    # No system message added.
    assert all(m.get("role") != "system" for m in sent["messages"])


@respx.mock
async def test_augment_replaces_existing_system_message(auth_client: AsyncClient) -> None:
    """An existing system message is rewritten in place, not duplicated."""
    await _seed_dataset(
        auth_client, rows=[{"input": "i1", "output": "o1"}]
    )
    route = respx.post(MOCK_OPENAI_URL).mock(
        return_value=Response(200, json=_OPENAI_RESPONSE)
    )

    await auth_client.post(
        "/v1/chat/completions?augment=true",
        json={
            "model": "gpt-4o-mini",
            "messages": [
                {"role": "system", "content": "be terse"},
                {"role": "user", "content": "hi"},
            ],
        },
    )
    sent = json.loads(route.calls[0].request.content)
    system_msgs = [m for m in sent["messages"] if m["role"] == "system"]
    assert len(system_msgs) == 1
    assert "be terse" in system_msgs[0]["content"]
    assert "<examples>" in system_msgs[0]["content"]
