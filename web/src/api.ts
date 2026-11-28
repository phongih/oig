export type Mode = 'tenant' | 'admin';
/** `via: 'google'`: admin signed in with Google; the session is an httpOnly cookie and `secret` is empty. */
export interface Session { mode: Mode; secret: string; label: string; via?: 'token' | 'google' }

/** Request headers for a session. Admin requests always carry X-OIG-Admin (CSRF guard for cookie sessions). */
export function authHeaders(s: Session): Record<string, string> {
  return { ...(s.secret ? { authorization: `Bearer ${s.secret}` } : {}), ...(s.mode === 'admin' ? { 'x-oig-admin': '1' } : {}) };
}

const KEY = 'oig.session';

export function loadSession(): Session | null {
  try {
    const raw = sessionStorage.getItem(KEY);
    return raw ? (JSON.parse(raw) as Session) : null;
  } catch {
    return null;
  }
}
export function saveSession(s: Session | null) {
  try {
    if (s) sessionStorage.setItem(KEY, JSON.stringify(s));
    else sessionStorage.removeItem(KEY);
  } catch {
    /* storage unavailable: session lives in memory only */
  }
}

export class ApiError extends Error {
  constructor(public status: number, message: string, public body: any = null) {
    super(message);
  }
}

export async function api<T>(session: Session, path: string, init: { method?: string; body?: unknown } = {}): Promise<T> {
  const res = await fetch(path, {
    method: init.method ?? 'GET',
    headers: {
      ...authHeaders(session),
      ...(init.body !== undefined ? { 'content-type': 'application/json' } : {}),
    },
    body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
  });
  const text = await res.text();
  let data: any = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = null;
  }
  // A Google session that expired (or was revoked) sends the admin back to sign-in.
  if (res.status === 401 && session.via === 'google') window.dispatchEvent(new Event('oig:signed-out'));
  if (!res.ok) throw new ApiError(res.status, data?.error ?? `HTTP ${res.status}`, data);
  return data as T;
}

// ── Types mirrored from the API ───────────────────────────────

export type SignalStatus = 'unverified' | 'verified' | 'rejected' | 'expired';

export interface Signal {
  id: string;
  pack_id: string;
  type: string;
  signal_key: string;
  label: string;
  status: SignalStatus;
  status_note: string | null;
  status_changed_at: string | null;
  first_seen_at: string;
  last_seen_at: string;
  event_at: string | null;
  occurrence_count: number;
  payload: Record<string, unknown>;
}

export interface Provenance {
  seen_at: string;
  context: string | null;
  document_id: string;
  canonical_url: string | null;
  title: string | null;
  published_at: string | null;
  language: string | null;
  near_duplicate_of: string | null;
  near_duplicate_distance: number | null;
  source_id: string;
  source_name: string;
  source_url: string;
  evidence_id: string;
  fetched_at: string;
  final_url: string;
  http_status: number;
  content_hash: string | null;
  adapter: string;
  adapter_version: string;
  policy_decision: { decision: string; rule: string; reason: string; evaluatedAt: string };
}

export interface Stats {
  byStatus: Partial<Record<SignalStatus, number>>;
  byPack: { pack_id: string; n: number }[];
  last24h: number;
  last7d: number;
  fresh_unverified: number;
  daily: { day: string; n: number }[];
  sources: { n: number; last_fetched_at: string | null };
}

/** Download an authenticated endpoint as a file (a plain link cannot send the bearer token). */
export async function downloadFile(session: Session, path: string, filename: string) {
  const res = await fetch(path, { headers: authHeaders(session) });
  if (!res.ok) throw new ApiError(res.status, `Tải về thất bại (HTTP ${res.status})`);
  const url = URL.createObjectURL(await res.blob());
  const a = document.createElement('a');
  a.href = url; a.download = filename; a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
