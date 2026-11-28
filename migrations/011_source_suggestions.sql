-- Suggested sources: found automatically, tried through the same policy path
-- as real collection, and only become sources when an admin accepts them.
CREATE TABLE source_suggestions (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  url           text NOT NULL UNIQUE,            -- the feed or page that was tried
  host          text NOT NULL,
  site_url      text,                            -- homepage the feed was discovered from
  kind          text NOT NULL CHECK (kind IN ('rss','http','api')),
  name          text NOT NULL,
  sector        text CHECK (sector IS NULL OR length(sector) BETWEEN 1 AND 60),
  origin        text NOT NULL CHECK (origin IN ('links','pack','ai')),
  reason        text NOT NULL,                   -- why it was suggested, in plain words
  draft         jsonb NOT NULL DEFAULT '{}'::jsonb,  -- source fields used if accepted
  evidence      jsonb NOT NULL DEFAULT '{}'::jsonb,  -- counts, example links, pack id (no personal data)
  probe         jsonb,                           -- dry-run result: items, latest, sample titles
  alternatives  jsonb NOT NULL DEFAULT '[]'::jsonb,  -- other feeds found on the same site
  score         real NOT NULL DEFAULT 0,
  status        text NOT NULL DEFAULT 'pending'
                  CHECK (status IN ('pending','accepted','dismissed','unusable')),
  status_note   text,
  retry_after   timestamptz,                     -- unusable: may be tried again after this
  source_id     uuid REFERENCES sources(id),
  decided_by    text,
  decided_at    timestamptz,
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX source_suggestions_status_idx ON source_suggestions (status, score DESC);
CREATE INDEX source_suggestions_host_idx ON source_suggestions (host);

CREATE TABLE source_discovery_runs (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  trigger      text NOT NULL,                    -- 'schedule' or 'admin:<who>'
  started_at   timestamptz NOT NULL DEFAULT now(),
  finished_at  timestamptz,
  status       text NOT NULL DEFAULT 'running' CHECK (status IN ('running','done','failed')),
  stats        jsonb NOT NULL DEFAULT '{}'::jsonb,
  error        text
);
CREATE INDEX source_discovery_runs_started_idx ON source_discovery_runs (started_at DESC);

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'oig_app') THEN
    GRANT SELECT, INSERT, UPDATE ON source_suggestions, source_discovery_runs TO oig_app;
  END IF;
END $$;
