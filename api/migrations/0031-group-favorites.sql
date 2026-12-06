CREATE TABLE user_group_favorites (
    user_id uuid NOT NULL,
    group_name text NOT NULL,
    created_at timestamptz DEFAULT now() NOT NULL,
    PRIMARY KEY (user_id, group_name),
    FOREIGN KEY (user_id, group_name) REFERENCES memberships(user_id, group_name) ON DELETE CASCADE
);
CREATE INDEX user_group_favorites_group_idx ON user_group_favorites (group_name);
