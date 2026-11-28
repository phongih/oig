-- Sector (ngành) groups sources for administration, e.g. "Giáo dục", "Bất động sản",
-- "Ngoại ngữ". Free text, admin-maintained; NULL = not yet assigned. It is an
-- organisational label only: it does not change policy, collection or packs.
ALTER TABLE sources ADD COLUMN sector text
  CHECK (sector IS NULL OR (length(sector) BETWEEN 1 AND 60 AND sector = btrim(sector)));
CREATE INDEX sources_sector_idx ON sources (lower(sector));

-- Return type changes, so drop and recreate.
DROP FUNCTION IF EXISTS oig_admin_source_overview();
CREATE FUNCTION oig_admin_source_overview()
RETURNS TABLE (id uuid, kind text, category text, sector text, name text, url text, enabled boolean,
               fetch_interval_minutes integer, last_fetched_at timestamptz,
               last_http_status integer, documents bigint, subscribers bigint,
               last_decision text, last_reason text, last_decision_at timestamptz)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT s.id, s.kind, s.category, s.sector, s.name, s.url, s.enabled, s.fetch_interval_minutes, s.last_fetched_at,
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
   ORDER BY s.sector NULLS LAST, s.name
$$;

REVOKE ALL ON FUNCTION oig_admin_source_overview() FROM PUBLIC;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'oig_app') THEN
    GRANT EXECUTE ON FUNCTION oig_admin_source_overview() TO oig_app;
  END IF;
END $$;
