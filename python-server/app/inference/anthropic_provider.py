"""Anthropic SDK wrapper — single client for the /v1/messages endpoint."""
from __future__ import annotations

import anthropic

from ..config import settings


class AnthropicProvider:
    def __init__(self) -> None:
        kwargs: dict = {"api_key": settings.anthropic_api_key}
        if settings.anthropic_base_url:
            kwargs["base_url"] = settings.anthropic_base_url
        self.client = anthropic.AsyncAnthropic(**kwargs)

    async def create(self, payload: dict):  # type: ignore[no-untyped-def]
        return await self.client.messages.create(**payload)


anthropic_provider = AnthropicProvider()
