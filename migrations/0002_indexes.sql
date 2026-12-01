-- Additional indexes for indexed PR lookups and Runner active-watcher hydration

CREATE INDEX IF NOT EXISTS idx_sessions_pr_number
  ON sessions(pr_number, updated_at DESC);

CREATE INDEX IF NOT EXISTS idx_sessions_status_updated
  ON sessions(status, updated_at DESC);

CREATE INDEX IF NOT EXISTS idx_sessions_pr_branch_lower
  ON sessions(LOWER(pr_branch));
