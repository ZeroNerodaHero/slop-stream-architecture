ALTER TABLE dms ADD COLUMN sealed jsonb;
ALTER TABLE dms ADD COLUMN sealed_v smallint;
ALTER TABLE dms ADD COLUMN sealed_mid bytea;
ALTER TABLE dms ADD COLUMN notice text CHECK (notice IN ('shield_on', 'shield_off', 'shield_nudge'));
ALTER TABLE dms ADD CONSTRAINT dms_sealed_shape CHECK (
    (sealed IS NULL AND sealed_v IS NULL AND sealed_mid IS NULL)
    OR (sealed IS NOT NULL AND sealed_v IS NOT NULL AND length(sealed_mid) = 16
        AND text = '' AND image IS NULL AND video IS NULL AND audio IS NULL AND reply_to IS NULL
        AND mentions = '{}' AND embed IS NULL AND call IS NULL AND mascot IS NULL)
) NOT VALID;
ALTER TABLE dms VALIDATE CONSTRAINT dms_sealed_shape;
CREATE UNIQUE INDEX dms_sealed_mid_idx ON dms (from_id, sealed_mid) WHERE sealed_mid IS NOT NULL;

CREATE TABLE dm_shield (
    a uuid NOT NULL REFERENCES streamers(id) ON DELETE CASCADE,
    b uuid NOT NULL REFERENCES streamers(id) ON DELETE CASCADE,
    enabled boolean NOT NULL,
    changed_by uuid REFERENCES streamers(id) ON DELETE SET NULL,
    control_id bigint REFERENCES dms(id) ON DELETE SET NULL,
    changed_at timestamptz DEFAULT now() NOT NULL,
    PRIMARY KEY (a, b),
    CHECK (a < b)
);

ALTER TABLE notifications ADD COLUMN sealed boolean DEFAULT false NOT NULL;
