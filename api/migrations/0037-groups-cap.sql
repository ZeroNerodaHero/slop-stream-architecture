ALTER TABLE streamers ADD COLUMN groups_cap integer CHECK (groups_cap BETWEEN 1 AND 100);
