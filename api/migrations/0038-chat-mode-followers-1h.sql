ALTER TABLE streamers DROP CONSTRAINT streamers_chat_mode_check;
ALTER TABLE streamers ADD CONSTRAINT streamers_chat_mode_check CHECK (chat_mode IN ('everyone', 'accounts', 'followers', 'followers_1h'));
