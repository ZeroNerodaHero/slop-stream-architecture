CREATE EXTENSION IF NOT EXISTS pg_trgm WITH SCHEMA public;

CREATE TABLE streamers (
    name text NOT NULL,
    bio text DEFAULT '' NOT NULL,
    updated_at timestamptz DEFAULT now() NOT NULL,
    password_hash text,
    created_at timestamptz DEFAULT now() NOT NULL,
    avatar bytea,
    avatar_at timestamptz,
    status text DEFAULT 'online' NOT NULL,
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    renamed_at timestamptz,
    offline_at timestamptz,
    offline_note text DEFAULT '' NOT NULL,
    socials jsonb DEFAULT '{"size": "medium", "links": [], "layout": "row"}'::jsonb NOT NULL,
    about text DEFAULT '' NOT NULL,
    notify jsonb DEFAULT '{}'::jsonb NOT NULL,
    about_page jsonb DEFAULT '{"blocks": []}'::jsonb NOT NULL,
    welcome_on boolean DEFAULT true NOT NULL,
    welcome text DEFAULT 'welcome to the chat!' NOT NULL,
    is_test boolean DEFAULT false NOT NULL,
    about_draft jsonb,
    about_live jsonb,
    external_chat text DEFAULT 'everyone' NOT NULL CHECK (external_chat IN ('off', 'studio', 'everyone')),
    chat_mode text DEFAULT 'everyone' NOT NULL CHECK (chat_mode IN ('everyone', 'accounts', 'followers')),
    PRIMARY KEY (name)
);
CREATE UNIQUE INDEX streamers_id_idx ON streamers (id);
CREATE INDEX streamers_name_trgm_idx ON streamers USING gin (name gin_trgm_ops);
CREATE INDEX streamers_people_idx ON streamers ((password_hash IS NOT NULL) DESC, updated_at DESC);
CREATE INDEX streamers_name_prefix_idx ON streamers (name text_pattern_ops);

CREATE TABLE groups (
    name text NOT NULL,
    badge text NOT NULL,
    color text NOT NULL,
    about text DEFAULT '' NOT NULL,
    created_by text,
    created_at timestamptz DEFAULT now() NOT NULL,
    created_by_id uuid,
    icon_at timestamptz,
    banner_at timestamptz,
    public boolean DEFAULT true NOT NULL,
    title text,
    tag integer,
    member_order text DEFAULT 'name' NOT NULL,
    owner_role text DEFAULT 'owner' NOT NULL,
    adult_content boolean DEFAULT false NOT NULL,
    adult_locked_by uuid,
    PRIMARY KEY (name),
    FOREIGN KEY (created_by) REFERENCES streamers(name) ON UPDATE CASCADE ON DELETE SET NULL,
    FOREIGN KEY (created_by_id) REFERENCES streamers(id) ON DELETE SET NULL
);

CREATE TABLE about_files (
    name text NOT NULL,
    id bigint NOT NULL,
    kind text NOT NULL,
    mime text NOT NULL,
    bytes integer NOT NULL,
    created_at timestamptz DEFAULT now() NOT NULL,
    PRIMARY KEY (name, id)
);

CREATE TABLE admin_pins (
    name text NOT NULL,
    user_id uuid NOT NULL,
    pinned_at timestamptz DEFAULT now() NOT NULL,
    PRIMARY KEY (name),
    FOREIGN KEY (user_id) REFERENCES streamers(id) ON DELETE CASCADE
);

CREATE TABLE bans (
    group_name text NOT NULL,
    user_id uuid NOT NULL,
    by_id uuid,
    reason text DEFAULT '' NOT NULL,
    banned_at timestamptz DEFAULT now() NOT NULL,
    PRIMARY KEY (group_name, user_id),
    FOREIGN KEY (by_id) REFERENCES streamers(id) ON DELETE SET NULL,
    FOREIGN KEY (group_name) REFERENCES groups(name) ON DELETE CASCADE,
    FOREIGN KEY (user_id) REFERENCES streamers(id) ON DELETE CASCADE
);

CREATE TABLE channels (
    server text NOT NULL,
    name text NOT NULL,
    about text DEFAULT '' NOT NULL,
    created_by_id uuid,
    created_at timestamptz DEFAULT now() NOT NULL,
    "position" integer DEFAULT 0 NOT NULL,
    cooldown integer DEFAULT 0 NOT NULL,
    kind text DEFAULT 'text' NOT NULL CHECK (kind IN ('text', 'voice')),
    user_limit integer DEFAULT 0 NOT NULL,
    home boolean DEFAULT false NOT NULL,
    PRIMARY KEY (server, name),
    FOREIGN KEY (created_by_id) REFERENCES streamers(id) ON DELETE SET NULL,
    FOREIGN KEY (server) REFERENCES groups(name) ON DELETE CASCADE
);
CREATE UNIQUE INDEX channels_one_home ON channels (server) WHERE home;

CREATE TABLE channel_mutes (
    user_id uuid NOT NULL,
    server text NOT NULL,
    channel text NOT NULL,
    muted_at timestamptz DEFAULT now() NOT NULL,
    PRIMARY KEY (user_id, server, channel),
    FOREIGN KEY (server, channel) REFERENCES channels(server, name) ON UPDATE CASCADE ON DELETE CASCADE,
    FOREIGN KEY (user_id) REFERENCES streamers(id) ON DELETE CASCADE
);

CREATE TABLE chat_images (
    id uuid NOT NULL,
    mime text NOT NULL,
    created_by uuid,
    created_at timestamptz DEFAULT now() NOT NULL,
    sha256 text,
    uploader_ip text,
    posted_kind text CHECK (posted_kind IN ('stream', 'group', 'dm')),
    posted_room text,
    posted_group text,
    posted_dm_a uuid,
    posted_dm_b uuid,
    posted_at timestamptz,
    nsfw boolean DEFAULT false NOT NULL,
    graphic boolean DEFAULT false NOT NULL,
    moderated boolean DEFAULT false NOT NULL,
    PRIMARY KEY (id),
    FOREIGN KEY (created_by) REFERENCES streamers(id) ON DELETE SET NULL
);

CREATE TABLE chat_lines (
    room text NOT NULL,
    id text NOT NULL,
    at timestamptz NOT NULL,
    seq bigint NOT NULL,
    speaker text NOT NULL,
    user_id uuid,
    text text NOT NULL,
    streamer boolean NOT NULL,
    verified boolean NOT NULL,
    badges jsonb DEFAULT '[]'::jsonb NOT NULL,
    search tsvector GENERATED ALWAYS AS (to_tsvector('simple'::regconfig, text)) STORED,
    image text,
    has_link boolean GENERATED ALWAYS AS ((text ~* '(^|[^[:alnum:]])(https?://|www\.)[^[:space:]]')) STORED,
    reply jsonb,
    video text,
    mentions text[] DEFAULT '{}' NOT NULL,
    audio text,
    guest text,
    PRIMARY KEY (room, id),
    FOREIGN KEY (user_id) REFERENCES streamers(id) ON DELETE SET NULL
);
CREATE INDEX chat_lines_image_idx ON chat_lines (room, at, seq) WHERE (image IS NOT NULL);
CREATE INDEX chat_lines_link_idx ON chat_lines (room, at, seq) WHERE has_link;
CREATE INDEX chat_lines_room_idx ON chat_lines (room, at, seq);
CREATE INDEX chat_lines_search_idx ON chat_lines USING gin (search);
CREATE INDEX chat_lines_user_idx ON chat_lines (user_id, room, at, seq);
CREATE INDEX chat_lines_video_idx ON chat_lines (room, at, seq) WHERE (video IS NOT NULL);

CREATE TABLE deploys (
    id bigserial NOT NULL,
    release text NOT NULL,
    commit text DEFAULT '' NOT NULL,
    deployed_at timestamptz DEFAULT now() NOT NULL,
    PRIMARY KEY (id)
);

CREATE TABLE dm_reads (
    reader_id uuid NOT NULL,
    peer_id uuid NOT NULL,
    last_read_id bigint NOT NULL,
    read_at timestamptz DEFAULT now() NOT NULL,
    PRIMARY KEY (reader_id, peer_id),
    FOREIGN KEY (peer_id) REFERENCES streamers(id) ON DELETE CASCADE,
    FOREIGN KEY (reader_id) REFERENCES streamers(id) ON DELETE CASCADE
);

CREATE TABLE dms (
    id bigserial NOT NULL,
    from_id uuid NOT NULL,
    to_id uuid NOT NULL,
    text text NOT NULL,
    sent_at timestamptz DEFAULT now() NOT NULL,
    image text,
    reply_to bigint,
    video text,
    mentions text[] DEFAULT '{}' NOT NULL,
    audio text,
    call jsonb,
    embed jsonb,
    embed_hidden boolean DEFAULT false NOT NULL,
    CONSTRAINT dms_check CHECK ((from_id <> to_id)),
    PRIMARY KEY (id),
    FOREIGN KEY (from_id) REFERENCES streamers(id) ON DELETE CASCADE,
    FOREIGN KEY (to_id) REFERENCES streamers(id) ON DELETE CASCADE
);
CREATE INDEX dms_from_idx ON dms (from_id, id DESC);
CREATE INDEX dms_thread_idx ON dms (LEAST(from_id, to_id), GREATEST(from_id, to_id), id DESC);
CREATE INDEX dms_to_idx ON dms (to_id, id DESC);

CREATE TABLE follows (
    follower_id uuid NOT NULL,
    followed_id uuid NOT NULL,
    followed_at timestamptz DEFAULT now() NOT NULL,
    CONSTRAINT follows_check CHECK ((follower_id <> followed_id)),
    PRIMARY KEY (follower_id, followed_id),
    FOREIGN KEY (followed_id) REFERENCES streamers(id) ON DELETE CASCADE,
    FOREIGN KEY (follower_id) REFERENCES streamers(id) ON DELETE CASCADE
);
CREATE INDEX follows_followed_idx ON follows (followed_id, followed_at DESC);

CREATE TABLE held_names (
    name text NOT NULL,
    user_id uuid NOT NULL,
    until timestamptz NOT NULL,
    PRIMARY KEY (name),
    FOREIGN KEY (user_id) REFERENCES streamers(id) ON DELETE CASCADE
);

CREATE TABLE logins (
    token_hash bytea NOT NULL,
    name text NOT NULL,
    created_at timestamptz DEFAULT now() NOT NULL,
    last_seen timestamptz DEFAULT now() NOT NULL,
    expires_at timestamptz NOT NULL,
    user_id uuid,
    PRIMARY KEY (token_hash),
    FOREIGN KEY (name) REFERENCES streamers(name) ON UPDATE CASCADE ON DELETE CASCADE,
    FOREIGN KEY (user_id) REFERENCES streamers(id) ON DELETE CASCADE
);
CREATE INDEX logins_name_idx ON logins (name);
CREATE INDEX logins_user_idx ON logins (user_id);

CREATE TABLE memberships (
    name text NOT NULL,
    group_name text NOT NULL,
    joined_at timestamptz DEFAULT now() NOT NULL,
    user_id uuid,
    owner boolean DEFAULT false NOT NULL,
    is_primary boolean DEFAULT false NOT NULL,
    PRIMARY KEY (name, group_name),
    FOREIGN KEY (group_name) REFERENCES groups(name) ON DELETE CASCADE,
    FOREIGN KEY (name) REFERENCES streamers(name) ON UPDATE CASCADE ON DELETE CASCADE,
    FOREIGN KEY (user_id) REFERENCES streamers(id) ON DELETE CASCADE
);
CREATE INDEX memberships_group_idx ON memberships (group_name);
CREATE UNIQUE INDEX memberships_one_primary_idx ON memberships (user_id) WHERE is_primary;
CREATE UNIQUE INDEX memberships_user_group_idx ON memberships (user_id, group_name);

CREATE TABLE notifications (
    id bigserial NOT NULL,
    user_id uuid NOT NULL,
    kind text NOT NULL,
    actor_id uuid NOT NULL,
    session bigint,
    text text DEFAULT '' NOT NULL,
    at timestamptz DEFAULT now() NOT NULL,
    read_at timestamptz,
    room text,
    PRIMARY KEY (id),
    FOREIGN KEY (actor_id) REFERENCES streamers(id) ON DELETE CASCADE,
    FOREIGN KEY (user_id) REFERENCES streamers(id) ON DELETE CASCADE
);
CREATE INDEX notifications_user_idx ON notifications (user_id, id DESC);

CREATE TABLE oauth_identities (
    user_id uuid NOT NULL,
    provider text NOT NULL,
    provider_user_id text NOT NULL,
    email text,
    created_at timestamptz DEFAULT now() NOT NULL,
    display_name text,
    avatar_url text,
    CONSTRAINT oauth_identities_provider_check CHECK ((provider ~ '^[a-z0-9_]{1,32}$')),
    UNIQUE (provider, provider_user_id),
    UNIQUE (user_id, provider),
    FOREIGN KEY (user_id) REFERENCES streamers(id) ON DELETE CASCADE
);

CREATE TABLE roles (
    group_name text NOT NULL,
    name text NOT NULL,
    color text NOT NULL,
    perms integer DEFAULT 0 NOT NULL,
    created_at timestamptz DEFAULT now() NOT NULL,
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    cooldown integer DEFAULT 0 NOT NULL,
    UNIQUE (group_name, name),
    PRIMARY KEY (id),
    FOREIGN KEY (group_name) REFERENCES groups(name) ON DELETE CASCADE
);

CREATE TABLE channel_roles (
    server text NOT NULL,
    channel text NOT NULL,
    role_id uuid NOT NULL,
    PRIMARY KEY (server, channel, role_id),
    FOREIGN KEY (role_id) REFERENCES roles(id) ON DELETE CASCADE,
    FOREIGN KEY (server, channel) REFERENCES channels(server, name) ON UPDATE CASCADE ON DELETE CASCADE
);
CREATE INDEX channel_roles_role_idx ON channel_roles (role_id);

CREATE TABLE role_members (
    user_id uuid NOT NULL,
    role_id uuid NOT NULL,
    PRIMARY KEY (role_id, user_id),
    FOREIGN KEY (role_id) REFERENCES roles(id) ON DELETE CASCADE,
    FOREIGN KEY (user_id) REFERENCES streamers(id) ON DELETE CASCADE
);
CREATE INDEX role_members_user_idx ON role_members (user_id);

CREATE TABLE sessions (
    id bigserial NOT NULL,
    name text NOT NULL,
    token bigint DEFAULT (floor((random() * ('9007199254740991'::bigint)::double precision)))::bigint NOT NULL,
    verified boolean DEFAULT false NOT NULL,
    started_at timestamptz DEFAULT now() NOT NULL,
    ended_at timestamptz,
    user_id uuid,
    last_beat_at timestamptz,
    ended_by text,
    PRIMARY KEY (id)
);
CREATE INDEX sessions_name_started_idx ON sessions (name, started_at DESC);
CREATE INDEX sessions_user_started_idx ON sessions (user_id, started_at DESC) WHERE (user_id IS NOT NULL);

CREATE TABLE stream_assets (
    name text NOT NULL,
    id bigint NOT NULL,
    mime text NOT NULL,
    bytes integer NOT NULL,
    created_at timestamptz DEFAULT now() NOT NULL,
    PRIMARY KEY (name, id)
);

CREATE TABLE stream_thumbs (
    name text NOT NULL,
    id bigint NOT NULL,
    created_at timestamptz DEFAULT now() NOT NULL,
    PRIMARY KEY (name, id)
);

CREATE TABLE timeouts (
    group_name text NOT NULL,
    user_id uuid NOT NULL,
    until timestamptz NOT NULL,
    by_id uuid,
    reason text DEFAULT '' NOT NULL,
    PRIMARY KEY (group_name, user_id),
    FOREIGN KEY (by_id) REFERENCES streamers(id) ON DELETE SET NULL,
    FOREIGN KEY (group_name) REFERENCES groups(name) ON DELETE CASCADE,
    FOREIGN KEY (user_id) REFERENCES streamers(id) ON DELETE CASCADE
);

CREATE TABLE channel_pins (
    server text NOT NULL,
    channel text NOT NULL,
    message_id text NOT NULL,
    line jsonb NOT NULL,
    speaker_id uuid,
    pinned_by uuid,
    pinned_at timestamptz DEFAULT now() NOT NULL,
    PRIMARY KEY (server, channel, message_id),
    FOREIGN KEY (server, channel) REFERENCES channels(server, name) ON UPDATE CASCADE ON DELETE CASCADE,
    FOREIGN KEY (speaker_id) REFERENCES streamers(id) ON DELETE SET NULL,
    FOREIGN KEY (pinned_by) REFERENCES streamers(id) ON DELETE SET NULL
);
CREATE INDEX channel_pins_newest_idx ON channel_pins (server, channel, pinned_at DESC);

CREATE TABLE voice_sessions (
    id bigserial NOT NULL,
    server text NOT NULL,
    channel text NOT NULL,
    user_id uuid NOT NULL,
    joined_at timestamptz DEFAULT now() NOT NULL,
    left_at timestamptz,
    PRIMARY KEY (id),
    FOREIGN KEY (server, channel) REFERENCES channels(server, name) ON UPDATE CASCADE ON DELETE CASCADE,
    FOREIGN KEY (user_id) REFERENCES streamers(id) ON DELETE CASCADE
);
CREATE INDEX voice_sessions_user_idx ON voice_sessions (user_id, joined_at DESC);

CREATE TABLE chat_reactions (
    room text NOT NULL,
    line_id text NOT NULL,
    emoji text NOT NULL,
    user_id uuid NOT NULL,
    at timestamptz DEFAULT now() NOT NULL,
    PRIMARY KEY (room, line_id, emoji, user_id),
    FOREIGN KEY (user_id) REFERENCES streamers(id) ON DELETE CASCADE
);

CREATE TABLE dm_reactions (
    dm_id bigint NOT NULL,
    emoji text NOT NULL,
    user_id uuid NOT NULL,
    at timestamptz DEFAULT now() NOT NULL,
    PRIMARY KEY (dm_id, emoji, user_id),
    FOREIGN KEY (dm_id) REFERENCES dms(id) ON DELETE CASCADE,
    FOREIGN KEY (user_id) REFERENCES streamers(id) ON DELETE CASCADE
);

CREATE TABLE chat_embeds (
    room text NOT NULL,
    line_id text NOT NULL,
    embed jsonb,
    hidden boolean DEFAULT false NOT NULL,
    created_at timestamptz DEFAULT now() NOT NULL,
    PRIMARY KEY (room, line_id)
);

CREATE TABLE chat_videos (
    id uuid NOT NULL,
    mime text NOT NULL,
    bytes integer NOT NULL,
    duration_ms integer NOT NULL,
    poster uuid,
    created_by uuid,
    created_at timestamptz DEFAULT now() NOT NULL,
    sha256 text,
    uploader_ip text,
    posted_kind text CHECK (posted_kind IN ('stream', 'group', 'dm')),
    posted_room text,
    posted_group text,
    posted_dm_a uuid,
    posted_dm_b uuid,
    posted_at timestamptz,
    PRIMARY KEY (id),
    FOREIGN KEY (poster) REFERENCES chat_images(id) ON DELETE SET NULL,
    FOREIGN KEY (created_by) REFERENCES streamers(id) ON DELETE SET NULL
);

CREATE TABLE chat_audio (
    id uuid NOT NULL,
    mime text NOT NULL,
    bytes integer NOT NULL,
    duration_ms integer NOT NULL,
    created_by uuid,
    created_at timestamptz DEFAULT now() NOT NULL,
    sha256 text,
    uploader_ip text,
    posted_kind text CHECK (posted_kind IN ('stream', 'group', 'dm')),
    posted_room text,
    posted_group text,
    posted_dm_a uuid,
    posted_dm_b uuid,
    posted_at timestamptz,
    peaks smallint[],
    PRIMARY KEY (id),
    FOREIGN KEY (created_by) REFERENCES streamers(id) ON DELETE SET NULL
);

CREATE TABLE media_removed (
    id uuid NOT NULL,
    kind text NOT NULL CHECK (kind IN ('image', 'video', 'audio')),
    removed_by uuid,
    removed_at timestamptz DEFAULT now() NOT NULL,
    PRIMARY KEY (id),
    FOREIGN KEY (removed_by) REFERENCES streamers(id) ON DELETE SET NULL
);

CREATE TABLE uploads (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    key text,
    kind text NOT NULL,
    uploader_id uuid,
    uploader_name text,
    uploader_ip text,
    sha256 text NOT NULL,
    bytes integer NOT NULL,
    mime text NOT NULL,
    nsfw boolean DEFAULT false NOT NULL,
    graphic boolean DEFAULT false NOT NULL,
    categories jsonb,
    scores jsonb,
    status text NOT NULL CHECK (status IN ('accepted', 'rejected')),
    created_at timestamptz DEFAULT now() NOT NULL,
    PRIMARY KEY (id),
    FOREIGN KEY (uploader_id) REFERENCES streamers(id) ON DELETE SET NULL
);
CREATE INDEX uploads_sha256_idx ON uploads (sha256);
CREATE INDEX uploads_uploader_idx ON uploads (uploader_id, created_at);

CREATE TABLE group_emotes (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    group_name text NOT NULL,
    name text NOT NULL,
    key text NOT NULL,
    created_by uuid,
    created_at timestamptz DEFAULT now() NOT NULL,
    sha256 text,
    uploader_ip text,
    PRIMARY KEY (id),
    UNIQUE (group_name, name),
    FOREIGN KEY (group_name) REFERENCES groups(name) ON DELETE CASCADE,
    FOREIGN KEY (created_by) REFERENCES streamers(id) ON DELETE SET NULL
);

CREATE TABLE site_jannies (
    user_id uuid NOT NULL,
    by_id uuid,
    added_at timestamptz DEFAULT now() NOT NULL,
    PRIMARY KEY (user_id),
    FOREIGN KEY (user_id) REFERENCES streamers(id) ON DELETE CASCADE,
    FOREIGN KEY (by_id) REFERENCES streamers(id) ON DELETE SET NULL
);

CREATE TABLE stream_jannies (
    stream_id uuid NOT NULL,
    user_id uuid NOT NULL,
    by_id uuid,
    added_at timestamptz DEFAULT now() NOT NULL,
    PRIMARY KEY (stream_id, user_id),
    FOREIGN KEY (stream_id) REFERENCES streamers(id) ON DELETE CASCADE,
    FOREIGN KEY (user_id) REFERENCES streamers(id) ON DELETE CASCADE,
    FOREIGN KEY (by_id) REFERENCES streamers(id) ON DELETE SET NULL
);
CREATE INDEX stream_jannies_user_idx ON stream_jannies (user_id);

CREATE TABLE stream_bans (
    stream_id uuid NOT NULL,
    user_id uuid NOT NULL,
    by_id uuid,
    reason text DEFAULT '' NOT NULL,
    banned_at timestamptz DEFAULT now() NOT NULL,
    PRIMARY KEY (stream_id, user_id),
    FOREIGN KEY (stream_id) REFERENCES streamers(id) ON DELETE CASCADE,
    FOREIGN KEY (user_id) REFERENCES streamers(id) ON DELETE CASCADE,
    FOREIGN KEY (by_id) REFERENCES streamers(id) ON DELETE SET NULL
);

CREATE TABLE stream_timeouts (
    stream_id uuid NOT NULL,
    user_id uuid NOT NULL,
    until timestamptz NOT NULL,
    by_id uuid,
    reason text DEFAULT '' NOT NULL,
    timed_at timestamptz DEFAULT now() NOT NULL,
    PRIMARY KEY (stream_id, user_id),
    FOREIGN KEY (stream_id) REFERENCES streamers(id) ON DELETE CASCADE,
    FOREIGN KEY (user_id) REFERENCES streamers(id) ON DELETE CASCADE,
    FOREIGN KEY (by_id) REFERENCES streamers(id) ON DELETE SET NULL
);

CREATE TABLE mod_log (
    id bigserial NOT NULL,
    stream_id uuid NOT NULL,
    actor_id uuid,
    actor_name text NOT NULL,
    action text NOT NULL,
    target_id uuid,
    target_name text DEFAULT '' NOT NULL,
    line_id text,
    snapshot jsonb,
    at timestamptz DEFAULT now() NOT NULL,
    target_guest text,
    PRIMARY KEY (id),
    FOREIGN KEY (stream_id) REFERENCES streamers(id) ON DELETE CASCADE,
    FOREIGN KEY (actor_id) REFERENCES streamers(id) ON DELETE SET NULL,
    FOREIGN KEY (target_id) REFERENCES streamers(id) ON DELETE SET NULL
);
CREATE INDEX mod_log_stream_idx ON mod_log (stream_id, at DESC);

CREATE TABLE chat_guest_key (
    one boolean DEFAULT true NOT NULL CHECK (one),
    key bytea NOT NULL,
    PRIMARY KEY (one)
);

CREATE TABLE chat_guests (
    id text NOT NULL,
    nick text NOT NULL,
    ip_hash text,
    seen_at timestamptz DEFAULT now() NOT NULL,
    PRIMARY KEY (id)
);

CREATE TABLE stream_guest_bans (
    stream_id uuid NOT NULL,
    guest_id text NOT NULL,
    ip_hash text,
    nick text NOT NULL,
    by_id uuid,
    reason text DEFAULT '' NOT NULL,
    banned_at timestamptz DEFAULT now() NOT NULL,
    PRIMARY KEY (stream_id, guest_id),
    FOREIGN KEY (stream_id) REFERENCES streamers(id) ON DELETE CASCADE,
    FOREIGN KEY (by_id) REFERENCES streamers(id) ON DELETE SET NULL
);
CREATE INDEX stream_guest_bans_ip_idx ON stream_guest_bans (stream_id, ip_hash);

CREATE TABLE stream_guest_timeouts (
    stream_id uuid NOT NULL,
    guest_id text NOT NULL,
    ip_hash text,
    nick text NOT NULL,
    until timestamptz NOT NULL,
    by_id uuid,
    reason text DEFAULT '' NOT NULL,
    timed_at timestamptz DEFAULT now() NOT NULL,
    PRIMARY KEY (stream_id, guest_id),
    FOREIGN KEY (stream_id) REFERENCES streamers(id) ON DELETE CASCADE,
    FOREIGN KEY (by_id) REFERENCES streamers(id) ON DELETE SET NULL
);
CREATE INDEX stream_guest_timeouts_ip_idx ON stream_guest_timeouts (stream_id, ip_hash);

CREATE TABLE stream_sessions (
    id bigint NOT NULL,
    streamer uuid NOT NULL,
    started_at timestamptz NOT NULL,
    ended_at timestamptz,
    peak_viewers integer DEFAULT 0 NOT NULL,
    PRIMARY KEY (id),
    FOREIGN KEY (id) REFERENCES sessions(id) ON DELETE CASCADE,
    FOREIGN KEY (streamer) REFERENCES streamers(id) ON DELETE CASCADE
);
CREATE INDEX stream_sessions_streamer_idx ON stream_sessions (streamer, started_at DESC);
CREATE INDEX stream_sessions_open_idx ON stream_sessions (id) WHERE ended_at IS NULL;

CREATE TABLE viewer_samples (
    session_id bigint NOT NULL,
    ts timestamptz NOT NULL,
    viewers integer NOT NULL,
    PRIMARY KEY (session_id, ts),
    FOREIGN KEY (session_id) REFERENCES stream_sessions(id) ON DELETE CASCADE
);

CREATE TABLE watch_sessions (
    session_id bigint NOT NULL,
    viewer uuid NOT NULL,
    joined_at timestamptz NOT NULL,
    left_at timestamptz NOT NULL,
    anon boolean NOT NULL,
    PRIMARY KEY (session_id, viewer, joined_at),
    FOREIGN KEY (session_id) REFERENCES stream_sessions(id) ON DELETE CASCADE
);

CREATE TABLE stream_destinations (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    user_id uuid NOT NULL,
    platform text NOT NULL CHECK (platform IN ('twitch', 'kick', 'youtube', 'custom')),
    external_id text,
    external_name text,
    access_token bytea,
    refresh_token bytea,
    token_expires_at timestamptz,
    scopes text,
    stream_url bytea,
    stream_key bytea,
    enabled boolean DEFAULT true NOT NULL,
    created_at timestamptz DEFAULT now() NOT NULL,
    updated_at timestamptz DEFAULT now() NOT NULL,
    CHECK ((platform = 'custom') = (external_id IS NULL)),
    PRIMARY KEY (id),
    FOREIGN KEY (user_id) REFERENCES streamers(id) ON DELETE CASCADE
);
CREATE UNIQUE INDEX stream_destinations_account ON stream_destinations (user_id, platform, external_id) WHERE external_id IS NOT NULL;
CREATE UNIQUE INDEX stream_destinations_one_owner ON stream_destinations (platform, external_id) WHERE external_id IS NOT NULL;
CREATE UNIQUE INDEX stream_destinations_one_per_platform ON stream_destinations (user_id, platform);
CREATE INDEX stream_destinations_user ON stream_destinations (user_id, created_at);

CREATE FUNCTION stream_account_one_owner() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
    kind text;
    ext text;
    other uuid;
BEGIN
    IF TG_TABLE_NAME = 'stream_destinations' THEN
        IF NEW.external_id IS NULL THEN
            RETURN NEW;
        END IF;
        kind := NEW.platform;
        ext := NEW.external_id;
    ELSE
        kind := NEW.provider;
        ext := NEW.provider_user_id;
    END IF;
    PERFORM pg_advisory_xact_lock(hashtextextended('stream-account:' || kind || ':' || ext, 0));
    IF TG_TABLE_NAME = 'stream_destinations' THEN
        SELECT user_id INTO other FROM oauth_identities WHERE provider = kind AND provider_user_id = ext AND user_id <> NEW.user_id LIMIT 1;
    ELSE
        SELECT user_id INTO other FROM stream_destinations WHERE platform = kind AND external_id = ext AND user_id <> NEW.user_id LIMIT 1;
    END IF;
    IF other IS NOT NULL THEN
        RAISE EXCEPTION 'that % account belongs to another login', kind USING ERRCODE = 'unique_violation';
    END IF;
    RETURN NEW;
END
$$;

CREATE TRIGGER stream_destinations_one_owner BEFORE INSERT OR UPDATE OF user_id, platform, external_id ON stream_destinations
    FOR EACH ROW EXECUTE FUNCTION stream_account_one_owner();

CREATE TRIGGER oauth_identities_one_owner BEFORE INSERT OR UPDATE OF user_id, provider, provider_user_id ON oauth_identities
    FOR EACH ROW EXECUTE FUNCTION stream_account_one_owner();

INSERT INTO groups (name, badge, color, about)
    VALUES ('bot', 'BOT', '#5865f2', 'automatic. the fake streams'' pretend chatters, and any chat socket that says it is one. nobody joins it.');
