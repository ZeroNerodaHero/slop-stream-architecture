ALTER TABLE groups ADD COLUMN shield_id uuid UNIQUE;
ALTER TABLE groups ADD COLUMN shield_epoch integer;
ALTER TABLE groups ADD COLUMN shield_at timestamptz;
ALTER TABLE groups ADD COLUMN shield_rotate_since timestamptz;
ALTER TABLE groups ADD CONSTRAINT groups_shield_shape CHECK ((shield_id IS NULL) = (shield_epoch IS NULL) AND (shield_id IS NULL OR public = false));

ALTER TABLE channels ADD COLUMN uid uuid DEFAULT gen_random_uuid() NOT NULL;
CREATE UNIQUE INDEX channels_uid_idx ON channels (uid);

CREATE TABLE group_keepers (
    group_name text NOT NULL REFERENCES groups(name) ON DELETE CASCADE,
    user_id uuid NOT NULL REFERENCES streamers(id) ON DELETE CASCADE,
    added_by uuid REFERENCES streamers(id) ON DELETE SET NULL,
    added_at timestamptz DEFAULT now() NOT NULL,
    PRIMARY KEY (group_name, user_id),
    FOREIGN KEY (user_id, group_name) REFERENCES memberships(user_id, group_name) ON DELETE CASCADE
);

CREATE TABLE group_epochs (
    group_name text NOT NULL REFERENCES groups(name) ON DELETE CASCADE,
    epoch integer NOT NULL CHECK (epoch >= 1),
    created_by uuid REFERENCES streamers(id) ON DELETE SET NULL,
    creator_kid bytea NOT NULL CHECK (length(creator_kid) = 16),
    commit bytea NOT NULL CHECK (length(commit) = 32),
    prev bytea CHECK (prev IS NULL OR length(prev) = 40),
    members_hash bytea NOT NULL CHECK (length(members_hash) = 32),
    reason text NOT NULL CHECK (reason IN ('create', 'remove', 'leave', 'ban', 'manual', 'keys-reset')),
    sig bytea NOT NULL CHECK (length(sig) = 64),
    created_at timestamptz DEFAULT now() NOT NULL,
    PRIMARY KEY (group_name, epoch),
    CHECK ((epoch = 1) = (prev IS NULL))
);

CREATE TABLE group_key_wraps (
    group_name text NOT NULL,
    epoch integer NOT NULL,
    user_id uuid NOT NULL,
    recipient_kid bytea NOT NULL CHECK (length(recipient_kid) = 16),
    wrapper_id uuid REFERENCES streamers(id) ON DELETE SET NULL,
    wrapper_kid bytea NOT NULL CHECK (length(wrapper_kid) = 16),
    epk bytea NOT NULL CHECK (length(epk) = 32),
    wrapped bytea NOT NULL CHECK (length(wrapped) = 40),
    sig bytea NOT NULL CHECK (length(sig) = 64),
    created_at timestamptz DEFAULT now() NOT NULL,
    PRIMARY KEY (group_name, epoch, user_id, recipient_kid),
    FOREIGN KEY (group_name, epoch) REFERENCES group_epochs(group_name, epoch) ON DELETE CASCADE,
    FOREIGN KEY (user_id, group_name) REFERENCES memberships(user_id, group_name) ON DELETE CASCADE
);
CREATE INDEX group_key_wraps_user_idx ON group_key_wraps (user_id, group_name, epoch DESC);

CREATE TABLE group_join_requests (
    group_name text NOT NULL REFERENCES groups(name) ON DELETE CASCADE,
    user_id uuid NOT NULL REFERENCES streamers(id) ON DELETE CASCADE,
    invite_code text,
    note text DEFAULT '' NOT NULL CHECK (char_length(note) <= 200),
    requested_at timestamptz DEFAULT now() NOT NULL,
    PRIMARY KEY (group_name, user_id)
);

CREATE TABLE group_invites (
    code text PRIMARY KEY CHECK (code ~ '^[A-Za-z0-9_-]{22}$'),
    group_name text NOT NULL REFERENCES groups(name) ON DELETE CASCADE,
    created_by uuid REFERENCES streamers(id) ON DELETE SET NULL,
    max_uses integer CHECK (max_uses IS NULL OR max_uses BETWEEN 1 AND 1000),
    uses integer DEFAULT 0 NOT NULL,
    auto_approve boolean DEFAULT true NOT NULL,
    expires_at timestamptz,
    revoked_at timestamptz,
    created_at timestamptz DEFAULT now() NOT NULL
);
CREATE INDEX group_invites_group_idx ON group_invites (group_name, created_at DESC);

CREATE TABLE sealed_lines (
    id bigserial PRIMARY KEY,
    server text NOT NULL,
    channel text NOT NULL,
    from_id uuid REFERENCES streamers(id) ON DELETE CASCADE,
    epoch integer NOT NULL,
    v smallint NOT NULL,
    env jsonb NOT NULL,
    mid bytea NOT NULL CHECK (length(mid) = 16),
    embed_hidden boolean DEFAULT false NOT NULL,
    sent_at timestamptz DEFAULT now() NOT NULL,
    FOREIGN KEY (server, channel) REFERENCES channels(server, name) ON UPDATE CASCADE ON DELETE CASCADE,
    UNIQUE (from_id, mid)
);
CREATE INDEX sealed_lines_channel_idx ON sealed_lines (server, channel, id DESC);
CREATE INDEX sealed_lines_user_idx ON sealed_lines (from_id, server, id DESC);

CREATE TABLE sealed_line_reactions (
    line_id bigint NOT NULL REFERENCES sealed_lines(id) ON DELETE CASCADE,
    emoji text NOT NULL,
    user_id uuid NOT NULL REFERENCES streamers(id) ON DELETE CASCADE,
    reacted_at timestamptz DEFAULT now() NOT NULL,
    PRIMARY KEY (line_id, emoji, user_id)
);

ALTER TABLE shield_blobs ADD COLUMN line_id bigint REFERENCES sealed_lines(id) ON DELETE SET NULL;
CREATE INDEX shield_blobs_line_idx ON shield_blobs (line_id) WHERE line_id IS NOT NULL;
