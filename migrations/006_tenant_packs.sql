-- Tenant-level Domain Pack settings (e.g. the watched-schools list), shared by
-- all of the tenant's subscriptions to that pack. A subscription's own
-- pack_config overrides keys it sets (shallow merge).
CREATE TABLE tenant_packs (
  tenant_id  uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  pack_id    text NOT NULL,
  config     jsonb NOT NULL DEFAULT '{}'::jsonb,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, pack_id)
);
ALTER TABLE tenant_packs ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON tenant_packs
  USING (tenant_id = oig_current_tenant()) WITH CHECK (tenant_id = oig_current_tenant());

-- Same signature: returns the effective (merged) config.
CREATE OR REPLACE FUNCTION oig_source_subscribers(p_source_id uuid)
RETURNS TABLE (tenant_id uuid, pack_id text, pack_config jsonb)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT ts.tenant_id, ts.pack_id, COALESCE(tp.config, '{}'::jsonb) || ts.pack_config
  FROM tenant_sources ts
  JOIN tenants t ON t.id = ts.tenant_id
  LEFT JOIN tenant_packs tp ON tp.tenant_id = ts.tenant_id AND tp.pack_id = ts.pack_id
  WHERE ts.source_id = p_source_id AND ts.enabled AND t.status = 'active'
$$;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'oig_app') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON tenant_packs TO oig_app;
    GRANT UPDATE (status, name) ON tenants TO oig_app;
  END IF;
END $$;
