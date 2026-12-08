-- Align migration history with runtime D1 schema (target column & issue dispatch guard)
ALTER TABLE runner_jobs ADD COLUMN target TEXT NOT NULL DEFAULT 'cloud';
CREATE INDEX IF NOT EXISTS idx_runner_jobs_target ON runner_jobs(target, status, lease_until, created_at);

CREATE TABLE IF NOT EXISTS issue_dispatch_guard (
  id TEXT PRIMARY KEY,
  issue_key TEXT NOT NULL,
  app_key TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_issue_dispatch_guard ON issue_dispatch_guard(issue_key, created_at);
