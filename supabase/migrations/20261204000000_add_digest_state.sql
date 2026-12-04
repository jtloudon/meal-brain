-- Recipe digest email: remembers when the last digest was sent so the next
-- one covers exactly "new since last time", even if a scheduled run was missed.
CREATE TABLE digest_state (
  id TEXT PRIMARY KEY,                 -- e.g. 'recipe_digest'
  last_sent_at TIMESTAMPTZ NOT NULL
);

-- RLS on with no policies: only the service role (the cron route) can read/write.
ALTER TABLE digest_state ENABLE ROW LEVEL SECURITY;
