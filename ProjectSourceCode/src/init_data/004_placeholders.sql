-- GitHub-only people ("placeholders"): someone added by their GitHub username
-- before they joined GitMatch. They are rows in users so connection requests,
-- projects and Laya areas work unchanged; their username is "gh:<login>",
-- which a real username can never be (real ones can't contain ":").
-- See src/lib/placeholders.js. Safe to run on every start.

ALTER TABLE users ADD COLUMN IF NOT EXISTS is_placeholder BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE users ADD COLUMN IF NOT EXISTS github_id BIGINT;
ALTER TABLE users ADD COLUMN IF NOT EXISTS added_by VARCHAR(50) REFERENCES users(username) ON DELETE SET NULL;

-- One placeholder per GitHub account (the numeric id survives renames).
CREATE UNIQUE INDEX IF NOT EXISTS users_placeholder_github_id
  ON users (github_id) WHERE is_placeholder;

-- People you passed on Matches; they stay hidden until you undo it.
CREATE TABLE IF NOT EXISTS passes (
  username   VARCHAR(50) NOT NULL REFERENCES users(username) ON DELETE CASCADE,
  passed     VARCHAR(50) NOT NULL REFERENCES users(username) ON DELETE CASCADE,
  created_at TIMESTAMP   NOT NULL DEFAULT NOW(),
  PRIMARY KEY (username, passed),
  CHECK (username <> passed)
);

-- Short notes for a user, e.g. "@x joined GitMatch and has your request".
CREATE TABLE IF NOT EXISTS notifications (
  notification_id SERIAL PRIMARY KEY,
  username   VARCHAR(50) NOT NULL REFERENCES users(username) ON DELETE CASCADE,
  body       VARCHAR(300) NOT NULL,
  link       VARCHAR(200),
  created_at TIMESTAMP NOT NULL DEFAULT NOW(),
  read_at    TIMESTAMP
);
CREATE INDEX IF NOT EXISTS notifications_unread ON notifications (username) WHERE read_at IS NULL;

-- GitHub accounts whose owner removed their placeholder; they can't be added again.
CREATE TABLE IF NOT EXISTS placeholder_optouts (
  github_id  BIGINT PRIMARY KEY,
  created_at TIMESTAMP NOT NULL DEFAULT NOW()
);
