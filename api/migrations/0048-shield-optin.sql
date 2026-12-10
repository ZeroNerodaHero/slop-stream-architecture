CREATE TABLE dm_shield_requests (
    a uuid NOT NULL REFERENCES streamers(id) ON DELETE CASCADE,
    b uuid NOT NULL REFERENCES streamers(id) ON DELETE CASCADE,
    requested_by uuid NOT NULL REFERENCES streamers(id) ON DELETE CASCADE,
    requested_at timestamptz DEFAULT now() NOT NULL,
    PRIMARY KEY (a, b),
    CHECK (a < b),
    CHECK (requested_by = a OR requested_by = b)
);
