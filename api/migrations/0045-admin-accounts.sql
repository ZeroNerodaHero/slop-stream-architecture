CREATE TABLE admin_accounts (
    id uuid PRIMARY KEY,
    username text NOT NULL UNIQUE CHECK (username ~ '^[a-z0-9_-]{2,32}$'),
    password_hash text NOT NULL,
    generation integer DEFAULT 0 NOT NULL,
    streamer_id uuid REFERENCES streamers(id) ON DELETE SET NULL,
    created_at timestamptz DEFAULT now() NOT NULL,
    created_by text NOT NULL,
    password_set_at timestamptz DEFAULT now() NOT NULL,
    revoked_at timestamptz,
    revoked_by text,
    last_login_at timestamptz,
    CHECK ((revoked_at IS NULL) = (revoked_by IS NULL))
);
