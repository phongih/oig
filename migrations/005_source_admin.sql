-- Source administration: which tenants subscribe to a source (admin view).
CREATE OR REPLACE FUNCTION oig_admin_source_subscriptions(p_source_id uuid)
RETURNS TABLE (tenant_id uuid, tenant_slug text, tenant_name text, pack_id text, pack_config jsonb, enabled boolean, created_at timestamptz)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT t.id, t.slug, t.name, ts.pack_id, ts.pack_config, ts.enabled, ts.created_at
    FROM tenant_sources ts JOIN tenants t ON t.id = ts.tenant_id
   WHERE ts.source_id = p_source_id
   ORDER BY t.name, ts.pack_id
$$;
REVOKE ALL ON FUNCTION oig_admin_source_subscriptions(uuid) FROM PUBLIC;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'oig_app') THEN
    GRANT EXECUTE ON FUNCTION oig_admin_source_subscriptions(uuid) TO oig_app;
  END IF;
END $$;

-- System audit rows (tenant_id IS NULL) are hidden from oig_app by RLS. Admin reads go through here.
CREATE OR REPLACE FUNCTION oig_admin_audit(p_limit integer, p_source_id text DEFAULT NULL)
RETURNS TABLE (id bigint, actor text, action text, target text, decision text, reason text, detail jsonb, at timestamptz)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT a.id, a.actor, a.action, a.target, a.decision, a.reason, a.detail, a.at
    FROM audit_log a
   WHERE a.tenant_id IS NULL AND (p_source_id IS NULL OR a.detail->>'sourceId' = p_source_id)
   ORDER BY a.id DESC
   LIMIT LEAST(GREATEST(p_limit, 1), 500)
$$;
REVOKE ALL ON FUNCTION oig_admin_audit(integer, text) FROM PUBLIC;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'oig_app') THEN
    GRANT EXECUTE ON FUNCTION oig_admin_audit(integer, text) TO oig_app;
  END IF;
END $$;
