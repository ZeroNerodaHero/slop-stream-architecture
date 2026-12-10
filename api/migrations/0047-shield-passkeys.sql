CREATE TABLE shield_passkeys (
    cred_hash bytea PRIMARY KEY CHECK (length(cred_hash) = 32),
    user_id uuid NOT NULL REFERENCES streamers(id) ON DELETE CASCADE,
    cred_id bytea NOT NULL CHECK (length(cred_id) BETWEEN 16 AND 1023),
    prf_salt bytea NOT NULL CHECK (length(prf_salt) = 32),
    kid bytea NOT NULL CHECK (length(kid) = 16),
    iv bytea NOT NULL CHECK (length(iv) = 12),
    ct bytea NOT NULL CHECK (length(ct) = 80),
    label text NOT NULL CHECK (char_length(label) BETWEEN 1 AND 40),
    aaguid bytea CHECK (aaguid IS NULL OR length(aaguid) = 16),
    transports text[] NOT NULL DEFAULT '{}',
    created_at timestamptz DEFAULT now() NOT NULL,
    last_used_at timestamptz
);
CREATE INDEX shield_passkeys_user_idx ON shield_passkeys (user_id, created_at);
