-- Guest bans and timeouts in a stream's chat, and its chat mode (docs/jannies.md): a guest has no
-- account, so the server hands each one a signed guest id, and keeps the ip only as a keyed hash.
-- Additive: new tables, new columns with defaults, nothing rewritten.

-- The one secret the guest tokens and ip hashes are signed with, the same for the api and chat.
CREATE TABLE chat_guest_key (
    one boolean PRIMARY KEY DEFAULT true CHECK (one),
    key bytea NOT NULL
);

-- The guests seen, by id: the nick they last spoke as and the hash of the ip they came from.
CREATE TABLE chat_guests (
    id text PRIMARY KEY,
    nick text NOT NULL,
    ip_hash text,
    seen_at timestamptz DEFAULT now() NOT NULL
);

ALTER TABLE chat_lines ADD COLUMN guest text;

-- No line from the guest id in the stream's chat until lifted, nor from the same ip hash for a day.
CREATE TABLE stream_guest_bans (
    stream_id uuid NOT NULL REFERENCES streamers(id) ON DELETE CASCADE,
    guest_id text NOT NULL,
    ip_hash text,
    nick text NOT NULL,
    by_id uuid REFERENCES streamers(id) ON DELETE SET NULL,
    reason text DEFAULT '' NOT NULL,
    banned_at timestamptz DEFAULT now() NOT NULL,
    PRIMARY KEY (stream_id, guest_id)
);
CREATE INDEX stream_guest_bans_ip_idx ON stream_guest_bans (stream_id, ip_hash);

-- The same until `until`.
CREATE TABLE stream_guest_timeouts (
    stream_id uuid NOT NULL REFERENCES streamers(id) ON DELETE CASCADE,
    guest_id text NOT NULL,
    ip_hash text,
    nick text NOT NULL,
    until timestamptz NOT NULL,
    by_id uuid REFERENCES streamers(id) ON DELETE SET NULL,
    reason text DEFAULT '' NOT NULL,
    timed_at timestamptz DEFAULT now() NOT NULL,
    PRIMARY KEY (stream_id, guest_id)
);
CREATE INDEX stream_guest_timeouts_ip_idx ON stream_guest_timeouts (stream_id, ip_hash);

ALTER TABLE mod_log ADD COLUMN target_guest text;

-- A stream timeout's reason (the moderator's optional words, as a ban keeps its own) and when it was set.
ALTER TABLE stream_timeouts ADD COLUMN reason text DEFAULT '' NOT NULL;
ALTER TABLE stream_timeouts ADD COLUMN timed_at timestamptz DEFAULT now() NOT NULL;

-- Who may talk in a stream's chat: everyone, accounts only, or the stream's followers only.
ALTER TABLE streamers ADD COLUMN chat_mode text DEFAULT 'everyone' NOT NULL CHECK (chat_mode IN ('everyone', 'accounts', 'followers'));
