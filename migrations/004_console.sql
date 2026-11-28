-- Console (admin views). Cross-tenant summaries return counts only, never tenant content.

CREATE OR REPLACE FUNCTION oig_admin_tenants()
RETURNS TABLE (id uuid, slug text, name text, status text, created_at timestamptz,
               llm_monthly_token_budget integer, active_keys bigint, subscriptions bigint, signals bigint)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT t.id, t.slug, t.name, t.status, t.created_at, t.llm_monthly_token_budget,
         (SELECT count(*) FROM api_keys k WHERE k.tenant_id = t.id AND k.revoked_at IS NULL),
         (SELECT count(*) FROM tenant_sources ts WHERE ts.tenant_id = t.id AND ts.enabled),
         (SELECT count(*) FROM signals s WHERE s.tenant_id = t.id)
    FROM tenants t ORDER BY t.created_at
$$;

CREATE OR REPLACE FUNCTION oig_admin_source_overview()
RETURNS TABLE (id uuid, kind text, category text, name text, url text, enabled boolean,
               fetch_interval_minutes integer, last_fetched_at timestamptz,
               last_http_status integer, documents bigint, subscribers bigint,
               last_decision text, last_reason text, last_decision_at timestamptz)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT s.id, s.kind, s.category, s.name, s.url, s.enabled, s.fetch_interval_minutes, s.last_fetched_at,
         (SELECT e.http_status FROM evidence e WHERE e.source_id = s.id ORDER BY e.fetched_at DESC LIMIT 1),
         (SELECT count(*) FROM documents d WHERE d.source_id = s.id),
         (SELECT count(*) FROM tenant_sources ts WHERE ts.source_id = s.id AND ts.enabled),
         a.decision, a.reason, a.at
    FROM sources s
    LEFT JOIN LATERAL (
      SELECT COALESCE(al.decision, CASE WHEN al.action = 'fetch.config_error' THEN 'deny' END) AS decision,
             CASE WHEN al.action = 'fetch.config_error' THEN 'config: ' || al.reason ELSE al.reason END AS reason, al.at
        FROM audit_log al
       WHERE al.tenant_id IS NULL AND al.action IN ('fetch', 'fetch.config_error') AND al.detail->>'sourceId' = s.id::text
       ORDER BY al.id DESC LIMIT 1
    ) a ON true
   ORDER BY s.name
$$;

CREATE INDEX IF NOT EXISTS audit_log_source_idx ON audit_log ((detail->>'sourceId'), id DESC) WHERE tenant_id IS NULL;

REVOKE ALL ON FUNCTION oig_admin_tenants() FROM PUBLIC;
REVOKE ALL ON FUNCTION oig_admin_source_overview() FROM PUBLIC;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'oig_app') THEN
    GRANT EXECUTE ON FUNCTION oig_admin_tenants(), oig_admin_source_overview() TO oig_app;
  END IF;
END $$;
