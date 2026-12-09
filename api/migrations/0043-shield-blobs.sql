CREATE TABLE shield_blobs (
    id uuid PRIMARY KEY,
    kind text NOT NULL CHECK (kind IN ('image', 'video', 'poster', 'audio', 'preview')),
    bytes integer NOT NULL CHECK (bytes > 16),
    created_by uuid REFERENCES streamers(id) ON DELETE SET NULL,
    token_id text NOT NULL,
    place_kind text NOT NULL CHECK (place_kind IN ('dm', 'group')),
    place_dm_a uuid REFERENCES streamers(id) ON DELETE CASCADE,
    place_dm_b uuid REFERENCES streamers(id) ON DELETE CASCADE,
    place_group text REFERENCES groups(name) ON DELETE CASCADE,
    dm_id bigint REFERENCES dms(id) ON DELETE SET NULL,
    posted_at timestamptz,
    created_at timestamptz DEFAULT now() NOT NULL,
    CHECK ((place_kind = 'dm' AND place_dm_a < place_dm_b AND place_group IS NULL)
        OR (place_kind = 'group' AND place_group IS NOT NULL AND place_dm_a IS NULL AND place_dm_b IS NULL))
);
CREATE INDEX shield_blobs_unposted_idx ON shield_blobs (created_at) WHERE posted_at IS NULL;
CREATE INDEX shield_blobs_dm_idx ON shield_blobs (dm_id) WHERE dm_id IS NOT NULL;

ALTER TABLE media_removed DROP CONSTRAINT media_removed_kind_check;
ALTER TABLE media_removed ADD CONSTRAINT media_removed_kind_check CHECK (kind IN ('image', 'video', 'audio', 'shield'));
