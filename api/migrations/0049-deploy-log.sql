ALTER TABLE deploys ADD COLUMN subject text DEFAULT '' NOT NULL;
ALTER TABLE deploys ADD COLUMN deployed_by text DEFAULT '' NOT NULL;
ALTER TABLE deploys ADD COLUMN build text DEFAULT '' NOT NULL;

CREATE TABLE client_build_events (
    hour timestamptz NOT NULL,
    build text NOT NULL,
    kind text NOT NULL,
    n bigint DEFAULT 0 NOT NULL,
    PRIMARY KEY (hour, build, kind)
);
