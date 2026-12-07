-- 1. Tenant-scoped per-file symbol index cached by Git blob SHA
CREATE TABLE IF NOT EXISTS file_index (
  id SERIAL PRIMARY KEY,
  installation_id BIGINT NOT NULL REFERENCES installations(installation_id) ON DELETE CASCADE,
  repo_id BIGINT NOT NULL,
  path TEXT NOT NULL,
  blob_sha TEXT NOT NULL,
  symbols JSONB NOT NULL,
  updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
  UNIQUE (installation_id, repo_id, path)
);

CREATE INDEX IF NOT EXISTS idx_file_index_lookup
  ON file_index (installation_id, repo_id, blob_sha);

-- 2. Failed fix learning log for negative examples ("do not do this")
CREATE TABLE IF NOT EXISTS failed_fixes (
  id SERIAL PRIMARY KEY,
  installation_id BIGINT NOT NULL REFERENCES installations(installation_id) ON DELETE CASCADE,
  repo_id BIGINT NOT NULL,
  category TEXT NOT NULL,
  bad_suggestion TEXT NOT NULL,
  failing_check TEXT NOT NULL,
  created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_failed_fixes_lookup
  ON failed_fixes (installation_id, category, created_at DESC);
