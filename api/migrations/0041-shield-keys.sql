CREATE TABLE shield_keys (
    user_id uuid PRIMARY KEY REFERENCES streamers(id) ON DELETE CASCADE,
    kid bytea NOT NULL UNIQUE CHECK (length(kid) = 16),
    x25519 bytea NOT NULL CHECK (length(x25519) = 32),
    ed25519 bytea NOT NULL CHECK (length(ed25519) = 32),
    binding_sig bytea NOT NULL CHECK (length(binding_sig) = 64),
    created_ms bigint NOT NULL,
    created_at timestamptz DEFAULT now() NOT NULL
);

CREATE TABLE shield_key_history (
    kid bytea PRIMARY KEY CHECK (length(kid) = 16),
    user_id uuid NOT NULL REFERENCES streamers(id) ON DELETE CASCADE,
    x25519 bytea NOT NULL CHECK (length(x25519) = 32),
    ed25519 bytea NOT NULL CHECK (length(ed25519) = 32),
    binding_sig bytea NOT NULL CHECK (length(binding_sig) = 64),
    created_ms bigint NOT NULL,
    retired_at timestamptz DEFAULT now() NOT NULL
);
CREATE INDEX shield_key_history_user_idx ON shield_key_history (user_id, retired_at DESC);
