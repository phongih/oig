-- Declarative Domain Packs (oig.pack/v1 manifests). Data only: the manifest is
-- interpreted by the shared engine; no code is ever stored or executed.
CREATE TABLE pack_definitions (
  id          text PRIMARY KEY CHECK (id ~ '^[a-z][a-z0-9-]{2,40}$'),
  version     text NOT NULL,
  status      text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'active', 'disabled')),
  manifest    jsonb NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE pack_definition_history (
  id          bigserial PRIMARY KEY,
  pack_id     text NOT NULL REFERENCES pack_definitions(id) ON DELETE CASCADE,
  version     text NOT NULL,
  manifest    jsonb NOT NULL,
  imported_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX pack_definition_history_idx ON pack_definition_history (pack_id, id DESC);

-- Admin view: how many tenants / subscriptions use each pack (counts only).
CREATE OR REPLACE FUNCTION oig_admin_pack_usage()
RETURNS TABLE (pack_id text, tenants bigint, subscriptions bigint, signals bigint)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT p.pack_id,
         (SELECT count(DISTINCT ts.tenant_id) FROM tenant_sources ts WHERE ts.pack_id = p.pack_id AND ts.enabled),
         (SELECT count(*) FROM tenant_sources ts WHERE ts.pack_id = p.pack_id AND ts.enabled),
         (SELECT count(*) FROM signals s WHERE s.pack_id = p.pack_id)
    FROM (SELECT DISTINCT pack_id FROM tenant_sources UNION SELECT id FROM pack_definitions) p
$$;
REVOKE ALL ON FUNCTION oig_admin_pack_usage() FROM PUBLIC;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'oig_app') THEN
    GRANT SELECT, INSERT, UPDATE ON pack_definitions, pack_definition_history TO oig_app;
    GRANT USAGE ON SEQUENCE pack_definition_history_id_seq TO oig_app;
    GRANT EXECUTE ON FUNCTION oig_admin_pack_usage() TO oig_app;
  END IF;
END $$;
