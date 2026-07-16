"""OpenAI SDK wrapper — single client for the /v1/chat/completions endpoint."""
from __future__ import annotations

import openai

from ..config import settings


class OpenAIProvider:
    def __init__(self) -> None:
        kwargs: dict = {"api_key": settings.openai_api_key}
        if settings.openai_base_url:
            kwargs["base_url"] = settings.openai_base_url
        self.client = openai.AsyncOpenAI(**kwargs)

    async def create(self, payload: dict):  # type: ignore[no-untyped-def]
        return await self.client.chat.completions.create(**payload)


openai_provider = OpenAIProvider()
