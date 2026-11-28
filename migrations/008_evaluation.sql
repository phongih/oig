-- Labelled evaluation sets: frozen snapshots of real items + human labels, and
-- the scored runs of a Domain Pack against them. Admin-only (no tenant data:
-- items are copies of global documents or text the admin pasted in).

CREATE TABLE eval_sets (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  pack_id    text NOT NULL,
  name       text NOT NULL CHECK (length(name) BETWEEN 1 AND 200),
  sector     text,
  -- Pack config the set is scored with (e.g. the watched-schools list). Frozen
  -- so a later edit of a tenant's list does not silently move the goalposts.
  config     jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE eval_items (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  set_id        uuid NOT NULL REFERENCES eval_sets(id) ON DELETE CASCADE,
  document_id   uuid REFERENCES documents(id) ON DELETE SET NULL,
  origin        text NOT NULL CHECK (origin IN ('sampled', 'manual')),
  source_name   text,
  source_kind   text NOT NULL DEFAULT 'rss',
  url           text,
  title         text,
  body_text     text NOT NULL,
  previous_body text,              -- watched pages: the version before this one
  published_at  timestamptz,
  label         jsonb,             -- NULL until labelled
  labeled_at    timestamptz,
  created_at    timestamptz NOT NULL DEFAULT now(),
  UNIQUE (set_id, document_id)
);
CREATE INDEX eval_items_set_idx ON eval_items (set_id, created_at);

CREATE TABLE eval_runs (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  set_id       uuid NOT NULL REFERENCES eval_sets(id) ON DELETE CASCADE,
  mode         text NOT NULL CHECK (mode IN ('rules', 'llm')),
  pack_version text NOT NULL,
  note         text,
  status       text NOT NULL DEFAULT 'running' CHECK (status IN ('running', 'done', 'error')),
  items        integer,
  metrics      jsonb,
  predictions  jsonb,
  tokens       integer NOT NULL DEFAULT 0,
  error        text,
  started_at   timestamptz NOT NULL DEFAULT now(),
  finished_at  timestamptz
);
CREATE INDEX eval_runs_set_idx ON eval_runs (set_id, started_at DESC);

CREATE TABLE eval_llm_cache (
  cache_key     text PRIMARY KEY,
  provider      text NOT NULL,
  model         text NOT NULL,
  response      jsonb NOT NULL,
  input_tokens  integer NOT NULL,
  output_tokens integer NOT NULL,
  created_at    timestamptz NOT NULL DEFAULT now()
);

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'oig_app') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON eval_sets, eval_items, eval_runs TO oig_app;
    GRANT SELECT, INSERT ON eval_llm_cache TO oig_app;
  END IF;
END $$;
