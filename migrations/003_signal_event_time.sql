-- S4: when the underlying event happened according to the source (e.g. a post's
-- publish time), earliest across occurrences. Distinct from first_seen_at
-- (when OIG discovered it).
ALTER TABLE signals ADD COLUMN event_at timestamptz;
CREATE INDEX signals_tenant_event_idx ON signals(tenant_id, event_at DESC NULLS LAST);

-- Maintenance needs to iterate tenants; RLS hides them otherwise. Returns ids only.
CREATE OR REPLACE FUNCTION oig_active_tenants()
RETURNS TABLE (id uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT t.id FROM tenants t WHERE t.status = 'active'
$$;
REVOKE ALL ON FUNCTION oig_active_tenants() FROM PUBLIC;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'oig_app') THEN
    GRANT EXECUTE ON FUNCTION oig_active_tenants() TO oig_app;
  END IF;
END $$;
