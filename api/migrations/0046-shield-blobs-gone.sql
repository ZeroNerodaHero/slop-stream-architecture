CREATE TABLE shield_blobs_gone (
    id uuid PRIMARY KEY,
    gone_at timestamptz DEFAULT now() NOT NULL
);

CREATE FUNCTION shield_blob_gone() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    INSERT INTO shield_blobs_gone (id) VALUES (OLD.id) ON CONFLICT (id) DO NOTHING;
    RETURN OLD;
END
$$;

CREATE TRIGGER shield_blobs_gone_after_delete AFTER DELETE ON shield_blobs
    FOR EACH ROW EXECUTE FUNCTION shield_blob_gone();
