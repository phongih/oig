-- ADR-001 §2.3 — Core schema.
-- Shared zone (no tenant_id): sources, evidence, documents.
-- Tenant zone (tenant_id + RLS): tenants, api_keys, tenant_sources, signals,
--   signal_occurrences, audit_log.
-- Run as the owner role. The application role `oig_app` must NOT have BYPASSRLS.

CREATE EXTENSION IF NOT EXISTS pgcrypto;

-- Current tenant from transaction-local setting; NULL when unset.
CREATE OR REPLACE FUNCTION oig_current_tenant() RETURNS uuid
LANGUAGE sql STABLE AS $$
  SELECT NULLIF(current_setting('app.tenant_id', true), '')::uuid
$$;

-- ───────────────────────────── Tenant zone ─────────────────────────────

CREATE TABLE tenants (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  slug        text NOT NULL UNIQUE CHECK (slug ~ '^[a-z0-9][a-z0-9-]{1,62}$'),
  name        text NOT NULL,
  status      text NOT NULL DEFAULT 'active' CHECK (status IN ('active','suspended')),
  created_at  timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE api_keys (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id   uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  key_prefix  text NOT NULL,
  key_hash    text NOT NULL UNIQUE,          -- sha256 hex of full key
  label       text NOT NULL DEFAULT '',
  scopes      text[] NOT NULL DEFAULT ARRAY['signals:read'],
  created_at  timestamptz NOT NULL DEFAULT now(),
  last_used_at timestamptz,
  revoked_at  timestamptz
);
CREATE INDEX api_keys_tenant_idx ON api_keys(tenant_id);

-- ───────────────────────────── Shared zone ─────────────────────────────

CREATE TABLE sources (
  id                     uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  kind                   text NOT NULL CHECK (kind IN ('rss','http','api','browser')),
  category               text NOT NULL DEFAULT 'web'
                           CHECK (category IN ('web','developer','community','authorized')),
  name                   text NOT NULL,
  url                    text NOT NULL UNIQUE,
  host                   text NOT NULL,
  enabled                boolean NOT NULL DEFAULT true,
  fetch_interval_minutes integer NOT NULL DEFAULT 60 CHECK (fetch_interval_minutes >= 5),
  min_interval_ms        integer,                          -- per-host politeness override
  allow_browser          boolean NOT NULL DEFAULT false,
  browser_justification  text,
  respect_robots         boolean NOT NULL DEFAULT true,    -- may only be false for 'authorized'
  retention_days         integer NOT NULL DEFAULT 90 CHECK (retention_days > 0),
  terms_reviewed_at      timestamptz,                      -- ToS review recorded by an operator
  terms_notes            text,
  config                 jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at             timestamptz NOT NULL DEFAULT now(),
  last_fetched_at        timestamptz,
  CHECK (NOT allow_browser OR browser_justification IS NOT NULL),
  CHECK (respect_robots OR category = 'authorized')
);
CREATE INDEX sources_host_idx ON sources(host);

-- Immutable record of every fetch attempt that was allowed by policy.
CREATE TABLE evidence (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  source_id        uuid NOT NULL REFERENCES sources(id),
  url              text NOT NULL,
  final_url        text NOT NULL,
  fetched_at       timestamptz NOT NULL DEFAULT now(),
  http_status      integer NOT NULL,
  content_type     text,
  content_hash     text,                 -- sha256 hex of raw body
  byte_size        integer NOT NULL DEFAULT 0,
  raw              bytea,                -- purged after retention; hash kept
  raw_ref_evidence_id uuid REFERENCES evidence(id), -- set when body identical to an earlier fetch
  raw_purged_at    timestamptz,
  adapter          text NOT NULL,
  adapter_version  text NOT NULL,
  response_headers jsonb NOT NULL DEFAULT '{}'::jsonb,
  policy_decision  jsonb NOT NULL
);
CREATE INDEX evidence_source_time_idx ON evidence(source_id, fetched_at DESC);
CREATE INDEX evidence_hash_idx ON evidence(content_hash);

-- Append-only: block UPDATE except the retention purge, and block DELETE.
CREATE OR REPLACE FUNCTION oig_evidence_guard() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'evidence is append-only';
  END IF;
  IF NEW.raw IS NOT NULL OR NEW.raw_purged_at IS NULL
     OR (to_jsonb(NEW) - 'raw' - 'raw_purged_at') <> (to_jsonb(OLD) - 'raw' - 'raw_purged_at') THEN
    RAISE EXCEPTION 'evidence is append-only (only retention purge allowed)';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER evidence_append_only BEFORE UPDATE OR DELETE ON evidence
  FOR EACH ROW EXECUTE FUNCTION oig_evidence_guard();

-- Normalized items. A changed body at the same URL is a new row (new version).
CREATE TABLE documents (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  source_id         uuid NOT NULL REFERENCES sources(id),
  first_evidence_id uuid NOT NULL REFERENCES evidence(id),
  last_evidence_id  uuid NOT NULL REFERENCES evidence(id),
  dedup_key         text NOT NULL,       -- external id, else canonical URL
  canonical_url     text,
  title             text,
  body_text         text NOT NULL DEFAULT '',
  author            text,
  published_at      timestamptz,
  language          text,
  content_hash      text NOT NULL,       -- sha256 of normalized title+body
  first_seen_at     timestamptz NOT NULL DEFAULT now(),
  last_seen_at      timestamptz NOT NULL DEFAULT now(),
  seen_count        integer NOT NULL DEFAULT 1,
  metadata          jsonb NOT NULL DEFAULT '{}'::jsonb,
  UNIQUE (source_id, dedup_key, content_hash)
);
CREATE INDEX documents_source_seen_idx ON documents(source_id, first_seen_at DESC);
CREATE INDEX documents_hash_idx ON documents(content_hash);

-- ─────────────────────── Tenant zone (continued) ───────────────────────

CREATE TABLE tenant_sources (
  tenant_id   uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  source_id   uuid NOT NULL REFERENCES sources(id),
  pack_id     text NOT NULL,
  pack_config jsonb NOT NULL DEFAULT '{}'::jsonb,
  enabled     boolean NOT NULL DEFAULT true,
  created_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, source_id, pack_id)
);
CREATE INDEX tenant_sources_source_idx ON tenant_sources(source_id);

CREATE TABLE signals (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id     uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  pack_id       text NOT NULL,
  pack_version  text NOT NULL,
  type          text NOT NULL,
  signal_key    text NOT NULL,           -- pack-defined identity, e.g. normalized referral URL
  label         text NOT NULL,
  score         numeric(6,4),
  payload       jsonb NOT NULL DEFAULT '{}'::jsonb,
  status        text NOT NULL DEFAULT 'unverified'
                  CHECK (status IN ('unverified','verified','rejected','expired')),
  status_note   text,
  status_changed_at timestamptz,
  first_seen_at timestamptz NOT NULL DEFAULT now(),
  last_seen_at  timestamptz NOT NULL DEFAULT now(),
  occurrence_count integer NOT NULL DEFAULT 1,
  UNIQUE (tenant_id, pack_id, type, signal_key)
);
CREATE INDEX signals_tenant_seen_idx ON signals(tenant_id, first_seen_at DESC);

-- Provenance chain: signal → document → evidence.
CREATE TABLE signal_occurrences (
  tenant_id   uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  signal_id   uuid NOT NULL REFERENCES signals(id) ON DELETE CASCADE,
  document_id uuid NOT NULL REFERENCES documents(id),
  context     text,                      -- short snippet around the match
  seen_at     timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (signal_id, document_id)
);

CREATE TABLE audit_log (
  id         bigserial PRIMARY KEY,
  tenant_id  uuid REFERENCES tenants(id) ON DELETE CASCADE,  -- NULL = system
  actor      text NOT NULL,
  action     text NOT NULL,
  target     text,
  decision   text CHECK (decision IN ('allow','deny')),
  reason     text,
  detail     jsonb NOT NULL DEFAULT '{}'::jsonb,
  at         timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX audit_log_at_idx ON audit_log(at DESC);

-- ───────────────────────────── Row-Level Security ─────────────────────────────

ALTER TABLE tenants            ENABLE ROW LEVEL SECURITY;
ALTER TABLE api_keys           ENABLE ROW LEVEL SECURITY;
ALTER TABLE tenant_sources     ENABLE ROW LEVEL SECURITY;
ALTER TABLE signals            ENABLE ROW LEVEL SECURITY;
ALTER TABLE signal_occurrences ENABLE ROW LEVEL SECURITY;
ALTER TABLE audit_log          ENABLE ROW LEVEL SECURITY;

CREATE POLICY tenant_isolation ON tenants
  USING (id = oig_current_tenant()) WITH CHECK (id = oig_current_tenant());
CREATE POLICY tenant_isolation ON api_keys
  USING (tenant_id = oig_current_tenant()) WITH CHECK (tenant_id = oig_current_tenant());
CREATE POLICY tenant_isolation ON tenant_sources
  USING (tenant_id = oig_current_tenant()) WITH CHECK (tenant_id = oig_current_tenant());
CREATE POLICY tenant_isolation ON signals
  USING (tenant_id = oig_current_tenant()) WITH CHECK (tenant_id = oig_current_tenant());
CREATE POLICY tenant_isolation ON signal_occurrences
  USING (tenant_id = oig_current_tenant()) WITH CHECK (tenant_id = oig_current_tenant());
-- Tenants read their own audit rows; system rows (NULL) are writable without a tenant.
CREATE POLICY tenant_read ON audit_log FOR SELECT
  USING (tenant_id = oig_current_tenant());
CREATE POLICY tenant_write ON audit_log FOR INSERT
  WITH CHECK (tenant_id IS NULL OR tenant_id = oig_current_tenant());

-- ───────────────────── Narrow cross-tenant system functions ─────────────────────
-- The worker must know which tenants subscribe to a source, and the API must
-- resolve an API key before a tenant is known. These are the ONLY RLS bypasses,
-- and each returns the minimum needed.

CREATE OR REPLACE FUNCTION oig_source_subscribers(p_source_id uuid)
RETURNS TABLE (tenant_id uuid, pack_id text, pack_config jsonb)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT ts.tenant_id, ts.pack_id, ts.pack_config
  FROM tenant_sources ts JOIN tenants t ON t.id = ts.tenant_id
  WHERE ts.source_id = p_source_id AND ts.enabled AND t.status = 'active'
$$;

CREATE OR REPLACE FUNCTION oig_resolve_api_key(p_key_hash text)
RETURNS TABLE (tenant_id uuid, api_key_id uuid, scopes text[])
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT k.tenant_id, k.id, k.scopes
  FROM api_keys k JOIN tenants t ON t.id = k.tenant_id
  WHERE k.key_hash = p_key_hash AND k.revoked_at IS NULL AND t.status = 'active'
$$;

CREATE OR REPLACE FUNCTION oig_active_sources()
RETURNS TABLE (id uuid, fetch_interval_minutes integer)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT s.id, s.fetch_interval_minutes FROM sources s
  WHERE s.enabled AND EXISTS (SELECT 1 FROM oig_source_subscribers(s.id))
$$;

REVOKE ALL ON FUNCTION oig_source_subscribers(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION oig_resolve_api_key(text)   FROM PUBLIC;
REVOKE ALL ON FUNCTION oig_active_sources()        FROM PUBLIC;

-- ───────────────────────────── Grants ─────────────────────────────
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'oig_app') THEN
    GRANT USAGE ON SCHEMA public TO oig_app;
    GRANT SELECT, INSERT, UPDATE ON tenants, api_keys, tenant_sources, signals,
      signal_occurrences, sources, documents TO oig_app;
    GRANT DELETE ON tenant_sources TO oig_app;
    GRANT SELECT, INSERT, UPDATE ON evidence TO oig_app;   -- UPDATE limited by trigger
    GRANT SELECT, INSERT ON audit_log TO oig_app;
    GRANT USAGE ON SEQUENCE audit_log_id_seq TO oig_app;
    GRANT EXECUTE ON FUNCTION oig_current_tenant(), oig_source_subscribers(uuid),
      oig_resolve_api_key(text), oig_active_sources() TO oig_app;
  END IF;
END $$;
