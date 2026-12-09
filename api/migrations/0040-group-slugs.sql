ALTER TABLE groups ADD COLUMN slug text;
CREATE UNIQUE INDEX groups_slug_idx ON groups (slug);

CREATE TABLE group_slugs (
    slug text NOT NULL,
    group_name text NOT NULL,
    made_at timestamptz DEFAULT now() NOT NULL,
    PRIMARY KEY (slug),
    FOREIGN KEY (group_name) REFERENCES groups(name) ON DELETE CASCADE
);
CREATE INDEX group_slugs_group_idx ON group_slugs (group_name);

INSERT INTO group_slugs (slug, group_name)
SELECT s.slug, s.name
FROM (
    SELECT g.name,
           CASE WHEN g.tag IS NULL THEN g.title ELSE left(g.title, 27) || '-' || lpad(g.tag::text, 4, '0') END AS slug
    FROM groups g
    WHERE g.renamed_at IS NOT NULL AND g.title IS NOT NULL AND g.title <> ''
) s
WHERE s.slug <> s.name AND NOT EXISTS (SELECT 1 FROM groups o WHERE o.name = s.slug)
ON CONFLICT (slug) DO NOTHING;

UPDATE groups g SET slug = a.slug FROM group_slugs a WHERE a.group_name = g.name;
