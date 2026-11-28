-- ADR-001 S3 — Intelligence Engine: language, near-duplicates, LLM cache/usage.

-- Language + simhash on documents (shared zone).
ALTER TABLE documents
  ADD COLUMN language_confidence real,
  ADD COLUMN simhash bigint,                       -- 64-bit simhash (signed storage)
  ADD COLUMN near_duplicate_of uuid REFERENCES documents(id),
  ADD COLUMN near_duplicate_distance smallint;

-- Near-duplicate lookup scans the recent window with bit_count(); this partial index keeps it to fingerprinted rows.
CREATE INDEX documents_simhash_recent_idx ON documents(first_seen_at DESC) WHERE simhash IS NOT NULL AND near_duplicate_of IS NULL;
CREATE INDEX documents_language_idx ON documents(language);

-- Per-tenant LLM budget. 0 = LLM disabled for the tenant (default).
ALTER TABLE tenants ADD COLUMN llm_monthly_token_budget integer NOT NULL DEFAULT 0
  CHECK (llm_monthly_token_budget >= 0);

-- Tenant-scoped LLM call log. Doubles as the response cache (cache_key) and the usage ledger.
CREATE TABLE llm_calls (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id      uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  cache_key      text NOT NULL,                 -- sha256(provider, model, task, redacted prompt)
  provider       text NOT NULL,
  model          text NOT NULL,
  task           text NOT NULL,
  pack_id        text,
  document_id    uuid REFERENCES documents(id),
  response       jsonb NOT NULL,
  input_tokens   integer NOT NULL DEFAULT 0,
  output_tokens  integer NOT NULL DEFAULT 0,
  created_at     timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, cache_key)
);
CREATE INDEX llm_calls_tenant_month_idx ON llm_calls(tenant_id, created_at);

ALTER TABLE llm_calls ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON llm_calls
  USING (tenant_id = oig_current_tenant()) WITH CHECK (tenant_id = oig_current_tenant());

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'oig_app') THEN
    GRANT SELECT, INSERT ON llm_calls TO oig_app;
  END IF;
END $$;
