-- Auto-indexing (0.0.11) part 3: per-index usage (for unused/ineffective retirement) and owner pins.

CREATE TABLE IF NOT EXISTS auto_index_usage (
  project_id UUID NOT NULL,
  index_id UUID NOT NULL,
  hour TIMESTAMPTZ NOT NULL,
  hits INTEGER NOT NULL DEFAULT 0,
  total_duration_ms BIGINT NOT NULL DEFAULT 0,
  PRIMARY KEY (project_id, index_id, hour)
);
CREATE INDEX IF NOT EXISTS idx_auto_index_usage_hour ON auto_index_usage (hour);

CREATE TABLE IF NOT EXISTS auto_index_pins (
  project_id UUID NOT NULL,
  index_id UUID NOT NULL,
  pinned_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (project_id, index_id)
);
