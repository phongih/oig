-- Webhooks: OIG pushes signal events to the tenant's own systems (EduOS, OGC).
-- Transactional outbox: a trigger on signals writes the delivery row in the
-- same transaction as the change, so no event is lost or sent for a change
-- that rolled back. A worker loop sends due deliveries and retries.

-- Monotonic change feed for polling clients (GET /v1/signals/changes).
CREATE SEQUENCE signal_change_seq;
ALTER TABLE signals ADD COLUMN change_seq bigint;
UPDATE signals SET change_seq = nextval('signal_change_seq');
ALTER TABLE signals ALTER COLUMN change_seq SET NOT NULL;
ALTER TABLE signals ALTER COLUMN change_seq SET DEFAULT nextval('signal_change_seq');
CREATE INDEX signals_tenant_change_idx ON signals (tenant_id, change_seq);

CREATE OR REPLACE FUNCTION oig_signal_touch() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.status IS DISTINCT FROM OLD.status OR NEW.occurrence_count IS DISTINCT FROM OLD.occurrence_count
     OR NEW.label IS DISTINCT FROM OLD.label OR NEW.payload IS DISTINCT FROM OLD.payload THEN
    NEW.change_seq := nextval('signal_change_seq');
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER signals_touch BEFORE UPDATE ON signals FOR EACH ROW EXECUTE FUNCTION oig_signal_touch();

CREATE TABLE webhook_endpoints (
  id                   uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id            uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  label                text NOT NULL DEFAULT '' CHECK (length(label) <= 100),
  url                  text NOT NULL CHECK (url ~ '^https://'),
  secret               text NOT NULL,              -- HMAC key; shown once, needed to sign
  events               text[] NOT NULL DEFAULT ARRAY['signal.created','signal.status_changed'],
  pack_ids             text[],                     -- NULL: every pack
  min_score            numeric(6,4),               -- NULL: every signal
  enabled              boolean NOT NULL DEFAULT true,
  disabled_reason      text,
  consecutive_failures integer NOT NULL DEFAULT 0,
  last_success_at      timestamptz,
  last_failure_at      timestamptz,
  created_at           timestamptz NOT NULL DEFAULT now(),
  CHECK (events <@ ARRAY['signal.created','signal.status_changed','ping'])
);
CREATE INDEX webhook_endpoints_tenant_idx ON webhook_endpoints (tenant_id);

CREATE TABLE webhook_deliveries (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id       uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  endpoint_id     uuid NOT NULL REFERENCES webhook_endpoints(id) ON DELETE CASCADE,
  event           text NOT NULL,
  signal_id       uuid REFERENCES signals(id) ON DELETE SET NULL,
  payload         jsonb NOT NULL,
  status          text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','delivered','failed')),
  attempts        integer NOT NULL DEFAULT 0,
  http_status     integer,
  error           text,
  next_attempt_at timestamptz NOT NULL DEFAULT now(),
  created_at      timestamptz NOT NULL DEFAULT now(),
  delivered_at    timestamptz
);
CREATE INDEX webhook_deliveries_due_idx ON webhook_deliveries (next_attempt_at) WHERE status = 'pending';
CREATE INDEX webhook_deliveries_endpoint_idx ON webhook_deliveries (endpoint_id, created_at DESC);

ALTER TABLE webhook_endpoints  ENABLE ROW LEVEL SECURITY;
ALTER TABLE webhook_deliveries ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON webhook_endpoints
  USING (tenant_id = oig_current_tenant()) WITH CHECK (tenant_id = oig_current_tenant());
CREATE POLICY tenant_isolation ON webhook_deliveries
  USING (tenant_id = oig_current_tenant()) WITH CHECK (tenant_id = oig_current_tenant());

-- The event body: what the tenant's system needs to show the signal and fetch its evidence.
CREATE OR REPLACE FUNCTION oig_signal_event(s signals) RETURNS jsonb LANGUAGE sql STABLE AS $$
  SELECT jsonb_build_object(
    'id', s.id, 'packId', s.pack_id, 'type', s.type, 'label', s.label, 'score', s.score,
    'status', s.status, 'statusNote', s.status_note, 'payload', s.payload,
    'firstSeenAt', s.first_seen_at, 'lastSeenAt', s.last_seen_at, 'eventAt', s.event_at,
    'occurrences', s.occurrence_count, 'changeSeq', s.change_seq)
$$;

-- Runs as the writer (oig_app) under the writer's tenant context, so RLS still applies.
CREATE OR REPLACE FUNCTION oig_signal_outbox() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  ev text;
BEGIN
  IF TG_OP = 'INSERT' THEN
    ev := 'signal.created';
  ELSIF NEW.status IS DISTINCT FROM OLD.status THEN
    ev := 'signal.status_changed';
  ELSE
    RETURN NULL;
  END IF;
  INSERT INTO webhook_deliveries (tenant_id, endpoint_id, event, signal_id, payload)
  SELECT NEW.tenant_id, e.id, ev, NEW.id,
         jsonb_build_object('event', ev, 'signal', oig_signal_event(NEW),
                            'previousStatus', CASE WHEN TG_OP = 'UPDATE' THEN OLD.status END)
    FROM webhook_endpoints e
   WHERE e.tenant_id = NEW.tenant_id AND e.enabled AND ev = ANY (e.events)
     AND (e.pack_ids IS NULL OR NEW.pack_id = ANY (e.pack_ids))
     AND (e.min_score IS NULL OR COALESCE(NEW.score, 0) >= e.min_score);
  RETURN NULL;
END $$;
CREATE TRIGGER signals_outbox AFTER INSERT OR UPDATE OF status ON signals
  FOR EACH ROW EXECUTE FUNCTION oig_signal_outbox();

-- Worker: claim due deliveries across tenants (the only cross-tenant read).
-- A claim is a 2-minute lease; SKIP LOCKED lets several workers share the queue.
CREATE OR REPLACE FUNCTION oig_claim_webhook_deliveries(p_limit integer)
RETURNS TABLE (id uuid, tenant_id uuid)
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path = public AS $$
  UPDATE webhook_deliveries d SET next_attempt_at = now() + interval '2 minutes'
   WHERE d.id IN (SELECT x.id FROM webhook_deliveries x
                   WHERE x.status = 'pending' AND x.next_attempt_at <= now()
                   ORDER BY x.next_attempt_at LIMIT p_limit FOR UPDATE SKIP LOCKED)
  RETURNING d.id, d.tenant_id
$$;
REVOKE ALL ON FUNCTION oig_claim_webhook_deliveries(integer) FROM PUBLIC;

-- Admin home: counts only.
CREATE OR REPLACE FUNCTION oig_admin_webhook_health()
RETURNS TABLE (tenant_id uuid, endpoints bigint, disabled bigint, failing bigint, pending bigint, failed_24h bigint)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT e.tenant_id, count(*), count(*) FILTER (WHERE NOT e.enabled),
         count(*) FILTER (WHERE e.consecutive_failures > 0),
         (SELECT count(*) FROM webhook_deliveries d WHERE d.tenant_id = e.tenant_id AND d.status = 'pending'),
         (SELECT count(*) FROM webhook_deliveries d WHERE d.tenant_id = e.tenant_id AND d.status = 'failed' AND d.created_at > now() - interval '24 hours')
    FROM webhook_endpoints e GROUP BY e.tenant_id
$$;
REVOKE ALL ON FUNCTION oig_admin_webhook_health() FROM PUBLIC;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'oig_app') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON webhook_endpoints TO oig_app;
    GRANT SELECT, INSERT, UPDATE ON webhook_deliveries TO oig_app;
    GRANT USAGE ON SEQUENCE signal_change_seq TO oig_app;
    GRANT EXECUTE ON FUNCTION oig_claim_webhook_deliveries(integer), oig_admin_webhook_health() TO oig_app;
  END IF;
END $$;
