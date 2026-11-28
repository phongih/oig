-- Admin sign-in with Google (console on the public domain). The static admin
-- token stays for the IAP tunnel and the CLI only.

-- Sessions: the cookie holds a random token; only its sha256 is stored.
CREATE TABLE admin_sessions (
  token_hash   text PRIMARY KEY,
  email        text NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT now(),
  expires_at   timestamptz NOT NULL,
  last_seen_at timestamptz NOT NULL DEFAULT now(),
  ip           text,
  user_agent   text,
  revoked_at   timestamptz
);
CREATE INDEX admin_sessions_email_idx ON admin_sessions (email, created_at DESC);

-- One-time OAuth state (CSRF), OIDC nonce and PKCE verifier for a sign-in in progress.
CREATE TABLE admin_login_states (
  state      text PRIMARY KEY,
  nonce      text NOT NULL,
  verifier   text NOT NULL,
  return_to  text,
  created_at timestamptz NOT NULL DEFAULT now()
);

-- Admin home: AI tokens used this month per tenant (counts only).
CREATE OR REPLACE FUNCTION oig_admin_ai_usage()
RETURNS TABLE (tenant_id uuid, used bigint)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT tenant_id, sum(input_tokens + output_tokens)
    FROM llm_calls WHERE created_at >= date_trunc('month', now()) GROUP BY tenant_id
$$;
-- Admin home: activity counts in the last 24 hours (counts only).
CREATE OR REPLACE FUNCTION oig_admin_activity()
RETURNS TABLE (documents bigint, signals bigint, fetches bigint, denied bigint)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT (SELECT count(*) FROM documents WHERE first_seen_at >= now() - interval '24 hours'),
         (SELECT count(*) FROM signals WHERE first_seen_at >= now() - interval '24 hours'),
         (SELECT count(*) FROM evidence WHERE fetched_at >= now() - interval '24 hours'),
         (SELECT count(*) FROM audit_log WHERE tenant_id IS NULL AND action = 'fetch' AND decision = 'deny'
             AND at >= now() - interval '24 hours' AND COALESCE(reason, '') NOT LIKE 'rate_limit%')
$$;
REVOKE ALL ON FUNCTION oig_admin_ai_usage(), oig_admin_activity() FROM PUBLIC;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'oig_app') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON admin_sessions, admin_login_states TO oig_app;
    GRANT EXECUTE ON FUNCTION oig_admin_ai_usage(), oig_admin_activity() TO oig_app;
  END IF;
END $$;
