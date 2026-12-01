CREATE TABLE fleet_audit (
    id bigserial PRIMARY KEY,
    at timestamptz NOT NULL DEFAULT now(),
    session uuid,
    kind text NOT NULL CHECK (kind IN ('login', 'login-failed', 'logout', 'action', 'shell-start', 'input', 'resize', 'shell-end')),
    who text NOT NULL,
    address text NOT NULL DEFAULT '',
    machine text NOT NULL DEFAULT '',
    container text NOT NULL DEFAULT '',
    detail text NOT NULL DEFAULT '',
    data bytea
);

CREATE INDEX fleet_audit_session ON fleet_audit (session, id);
CREATE INDEX fleet_audit_at ON fleet_audit (at);

CREATE FUNCTION fleet_audit_append_only() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    RAISE EXCEPTION 'fleet_audit is append-only';
END
$$;

CREATE TRIGGER fleet_audit_no_update BEFORE UPDATE OR DELETE ON fleet_audit FOR EACH ROW EXECUTE FUNCTION fleet_audit_append_only();
CREATE TRIGGER fleet_audit_no_truncate BEFORE TRUNCATE ON fleet_audit FOR EACH STATEMENT EXECUTE FUNCTION fleet_audit_append_only();
