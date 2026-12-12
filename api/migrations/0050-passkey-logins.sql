CREATE TABLE passkey_logins (
    cred_hash bytea PRIMARY KEY CHECK (length(cred_hash) = 32),
    user_id uuid NOT NULL REFERENCES streamers(id) ON DELETE CASCADE,
    cred_id bytea NOT NULL CHECK (length(cred_id) BETWEEN 16 AND 1023),
    public_key bytea NOT NULL CHECK (length(public_key) BETWEEN 32 AND 1024),
    alg integer NOT NULL CHECK (alg IN (-7, -8, -257)),
    sign_count bigint NOT NULL DEFAULT 0 CHECK (sign_count BETWEEN 0 AND 4294967295),
    label text NOT NULL CHECK (char_length(label) BETWEEN 1 AND 40),
    created_at timestamptz DEFAULT now() NOT NULL,
    last_used_at timestamptz
);
CREATE INDEX passkey_logins_user_idx ON passkey_logins (user_id, created_at);
