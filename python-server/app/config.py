"""Application settings loaded from environment / .env.

No env prefix: fields map to uppercased env vars (e.g. ``openai_api_key`` -> ``OPENAI_API_KEY``).
Provider keys are service-side only and never exposed to clients.
"""
from __future__ import annotations

from pydantic_settings import BaseSettings, SettingsConfigDict


class Settings(BaseSettings):
    model_config = SettingsConfigDict(env_file=".env", env_file_encoding="utf-8", extra="ignore")

    # Database
    db_host: str = "localhost"
    db_port: int = 5432
    db_user: str = "oc"
    db_password: str = "oc"
    db_name: str = "opencontext_python"

    # JWT
    jwt_secret: str = "change-me-in-prod"
    jwt_algorithm: str = "HS256"
    access_ttl_minutes: int = 15
    refresh_ttl_days: int = 7

    # Provider keys (service-side)
    openai_api_key: str = ""
    openai_base_url: str | None = None
    anthropic_api_key: str = ""
    anthropic_base_url: str | None = None

    # Default models when client omits model
    openai_default_model: str = "gpt-4o-mini"
    anthropic_default_model: str = "claude-3-5-haiku-latest"

    # Default quota assigned on registration. Per-request cap matches the
    # client's DEFAULT_MAX_TOKENS (32k, aligned with Claude Code's documented
    # default — anthropics/claude-code#18963) so a fresh user isn't immediately
    # capped below what the agent loop asks for.
    default_daily_token_limit: int = 100_000
    default_max_tokens_per_request: int = 32_000

    # Prompt augmentation
    augment_top_n: int = 3

    @property
    def database_url(self) -> str:
        return (
            f"postgresql+asyncpg://{self.db_user}:{self.db_password}"
            f"@{self.db_host}:{self.db_port}/{self.db_name}"
        )

    @property
    def admin_database_url(self) -> str:
        # Maintenance DB used to CREATE DATABASE on first run.
        return (
            f"postgresql+asyncpg://{self.db_user}:{self.db_password}"
            f"@{self.db_host}:{self.db_port}/postgres"
        )


settings = Settings()
