import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { db, withTenant } from '../../lib/db.js';
import { logger } from '../../lib/logger.js';
import type { RawFetcher } from '../collection/raw-fetch.js';

/** Retry after each failed attempt; the 8th failure is final (about 45 hours in total). */
export const RETRY_DELAYS_MIN = [1, 5, 30, 120, 360, 720, 1440];
export const MAX_ATTEMPTS = RETRY_DELAYS_MIN.length + 1;
/** An endpoint that keeps failing is switched off so it stops piling up deliveries. */
export const DISABLE_AFTER_FAILURES = 50;
const MAX_RESPONSE_BYTES = 16 * 1024;

export function generateWebhookSecret(): string {
  return `whsec_${randomBytes(32).toString('base64url')}`;
}

/** Stripe-style signature over "<timestamp>.<raw body>". */
export function signPayload(secret: string, timestamp: number, body: string): string {
  return createHmac('sha256', secret).update(`${timestamp}.${body}`).digest('hex');
}

export function signatureHeader(secret: string, timestamp: number, body: string): string {
  return `t=${timestamp},v1=${signPayload(secret, timestamp, body)}`;
}

/** Reference check for receivers (also used in tests): signature valid and at most `toleranceSec` old. */
export function verifySignature(secret: string, header: string, body: string, nowSec = Math.floor(Date.now() / 1000), toleranceSec = 300): boolean {
  const parts = Object.fromEntries(header.split(',').map((p) => p.trim().split('=') as [string, string]));
  const t = Number(parts.t);
  if (!Number.isFinite(t) || !parts.v1 || Math.abs(nowSec - t) > toleranceSec) return false;
  const want = Buffer.from(signPayload(secret, t, body), 'hex');
  const got = Buffer.from(parts.v1, 'hex');
  return got.length === want.length && timingSafeEqual(got, want);
}

export type WebhookSender = (url: string, init: { headers: Record<string, string>; body: string }) => Promise<{ status: number }>;

/** Outbound POST through the SSRF-guarded fetcher (no private networks, no redirects followed). */
export function senderFrom(raw: RawFetcher): WebhookSender {
  return async (url, init) => {
    const r = await raw(url, { method: 'POST', headers: init.headers, body: init.body, accept: 'application/json, */*', maxBytes: MAX_RESPONSE_BYTES });
    return { status: r.status };
  };
}

export function buildRequest(d: { id: string; event: string; created_at: Date | string; payload: unknown }, secret: string, now = Date.now()) {
  const body = JSON.stringify({ id: d.id, event: d.event, createdAt: new Date(d.created_at).toISOString(), data: d.payload });
  const ts = Math.floor(now / 1000);
  return {
    body,
    headers: {
      'content-type': 'application/json',
      'oig-event': d.event,
      'oig-delivery': d.id,
      'oig-signature': signatureHeader(secret, ts, body),
    },
  };
}

/** Send one claimed delivery and record the outcome, all under the tenant's RLS context. */
export async function deliverOne(id: string, tenantId: string, send: WebhookSender): Promise<'delivered' | 'retry' | 'failed' | 'skipped'> {
  const row = await withTenant(tenantId, async (tx) => (await tx.query(
    `SELECT d.id, d.event, d.payload, d.created_at, d.attempts, d.status, e.id AS endpoint_id, e.url, e.secret, e.enabled
       FROM webhook_deliveries d JOIN webhook_endpoints e ON e.id = d.endpoint_id WHERE d.id = $1`, [id])).rows[0]);
  if (!row || row.status !== 'pending') return 'skipped';
  if (!row.enabled) {
    await withTenant(tenantId, (tx) => tx.query(
      `UPDATE webhook_deliveries SET status = 'failed', error = 'Endpoint đang tắt' WHERE id = $1`, [id]));
    return 'failed';
  }

  const req = buildRequest(row, row.secret);
  let status: number | null = null;
  let error: string | null = null;
  try {
    status = (await send(row.url, req)).status;
    if (status < 200 || status >= 300) error = `HTTP ${status}`;
  } catch (e) {
    error = (e as Error).message.slice(0, 300);
  }
  const attempts = row.attempts + 1;
  const ok = error === null;
  const gone = status === 410;
  const final = ok || gone || attempts >= MAX_ATTEMPTS;
  const outcome = ok ? 'delivered' : final ? 'failed' : 'retry';

  await withTenant(tenantId, async (tx) => {
    await tx.query(
      `UPDATE webhook_deliveries SET attempts = $2, http_status = $3, error = $4,
              status = $5, delivered_at = CASE WHEN $5 = 'delivered' THEN now() END,
              next_attempt_at = now() + ($6::int * interval '1 minute')
        WHERE id = $1`,
      [id, attempts, status, error, ok ? 'delivered' : final ? 'failed' : 'pending', RETRY_DELAYS_MIN[attempts - 1] ?? 0]);
    if (ok) {
      await tx.query(`UPDATE webhook_endpoints SET consecutive_failures = 0, last_success_at = now() WHERE id = $1`, [row.endpoint_id]);
    } else {
      const e = await tx.query(
        `UPDATE webhook_endpoints SET consecutive_failures = consecutive_failures + 1, last_failure_at = now() WHERE id = $1
         RETURNING consecutive_failures`, [row.endpoint_id]);
      const n = e.rows[0]?.consecutive_failures ?? 0;
      if (gone || n >= DISABLE_AFTER_FAILURES) {
        const reason = gone ? 'Hệ thống nhận trả về 410 Gone' : `Lỗi ${n} lần liên tiếp`;
        await tx.query(`UPDATE webhook_endpoints SET enabled = false, disabled_reason = $2 WHERE id = $1`, [row.endpoint_id, reason]);
        // Nothing else will be sent to it; close what is queued.
        await tx.query(`UPDATE webhook_deliveries SET status = 'failed', error = $2 WHERE endpoint_id = $1 AND status = 'pending'`,
          [row.endpoint_id, `Endpoint đã tắt: ${reason}`]);
      }
    }
  });
  return outcome;
}

/** One dispatcher tick: claim due deliveries and send them, a few at a time. */
export async function dispatchDue(send: WebhookSender, opts: { batch?: number; concurrency?: number } = {}): Promise<Record<string, number>> {
  const { rows } = await db().query('SELECT id, tenant_id FROM oig_claim_webhook_deliveries($1)', [opts.batch ?? 50]);
  const counts: Record<string, number> = { delivered: 0, retry: 0, failed: 0, skipped: 0 };
  const queue = [...rows];
  const workers = Array.from({ length: Math.min(opts.concurrency ?? 4, queue.length) }, async () => {
    for (let r = queue.shift(); r; r = queue.shift()) {
      try {
        counts[await deliverOne(r.id, r.tenant_id, send)]!++;
      } catch (e) {
        logger.error({ err: e, deliveryId: r.id }, 'webhook delivery crashed');
      }
    }
  });
  await Promise.all(workers);
  return counts;
}
