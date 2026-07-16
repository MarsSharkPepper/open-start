-- open-context initial schema

CREATE TABLE users (
    id          BIGSERIAL PRIMARY KEY,
    created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE api_keys (
    id          BIGSERIAL PRIMARY KEY,
    user_id     BIGINT NOT NULL REFERENCES users(id),
    key_hash    VARCHAR(64) NOT NULL UNIQUE,
    label       VARCHAR(255),
    created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
    revoked_at  TIMESTAMPTZ
);
CREATE INDEX idx_api_keys_hash ON api_keys(key_hash) WHERE revoked_at IS NULL;

CREATE TABLE events (
    id               BIGSERIAL PRIMARY KEY,
    user_id          BIGINT NOT NULL REFERENCES users(id),
    client_event_id  VARCHAR(64) NOT NULL,
    agent            VARCHAR(32) NOT NULL,
    event_type       VARCHAR(64),
    captured_at      TIMESTAMPTZ NOT NULL,
    received_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    payload          JSONB NOT NULL,
    CONSTRAINT uq_events_user_client_event UNIQUE (user_id, client_event_id)
);
CREATE INDEX idx_events_user_captured ON events(user_id, captured_at DESC);
CREATE INDEX idx_events_user_agent_type ON events(user_id, agent, event_type);
