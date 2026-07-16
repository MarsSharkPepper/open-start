"""SSE framing helpers."""
from __future__ import annotations

import json

DONE = b"data: [DONE]\n\n"


def frame(data: object, event: str | None = None) -> bytes:
    """Render one SSE frame: optional ``event:`` line + ``data:`` JSON line."""
    parts: list[str] = []
    if event is not None:
        parts.append(f"event: {event}")
    parts.append(f"data: {json.dumps(data, ensure_ascii=False)}")
    return ("\n".join(parts) + "\n\n").encode()
