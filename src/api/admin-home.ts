import { db } from '../lib/db.js';
import { listPacks } from '../packs/index.js';
import { tenantReadiness } from './onboarding.js';

/**
 * Admin home: is the system healthy, and what needs doing? Counts and names
 * only (no tenant content), like every other admin view.
 */

type Tone = 'bad' | 'warn' | 'info';
interface Todo { tone: Tone; text: string; href: string }

function sourceHealth(s: { enabled: boolean; last_decision: string | null; last_reason: string | null; last_http_status: number | null }) {
  if (!s.enabled) return 'paused';
  if (!s.last_decision) return 'new';
  if (s.last_decision === 'deny') {
    if ((s.last_reason ?? '').startsWith('rate_limit')) return 'ok';
    if ((s.last_reason ?? '').startsWith('config:')) return 'config';
    return 'blocked';
  }
  if (s.last_http_status && s.last_http_status >= 400) return 'http';
  return 'ok';
}

export async function adminHome() {
  const [sources, tenants, usage, activity, defs, evals, sugg, hooks] = await Promise.all([
    db().query('SELECT * FROM oig_admin_source_overview()'),
    db().query('SELECT * FROM oig_admin_tenants()'),
    db().query('SELECT * FROM oig_admin_ai_usage()'),
    db().query('SELECT * FROM oig_admin_activity()'),
    db().query(`SELECT id, status, manifest->>'name' AS name FROM pack_definitions`),
    db().query(`SELECT DISTINCT s.pack_id FROM eval_sets s JOIN eval_runs r ON r.set_id = s.id AND r.status = 'done'`),
    db().query(`SELECT count(*)::int AS n FROM source_suggestions WHERE status = 'pending'`),
    db().query('SELECT * FROM oig_admin_webhook_health()'),
  ]);
  const hookHealth = new Map(hooks.rows.map((h) => [h.tenant_id, h]));

  const health = { ok: 0, new: 0, paused: 0, config: 0, blocked: 0, http: 0 };
  const failing: { id: string; name: string; problem: string; reason: string | null; subscribers: number }[] = [];
  for (const s of sources.rows) {
    const h = sourceHealth(s) as keyof typeof health;
    health[h]++;
    if (h === 'config' || h === 'blocked' || h === 'http') {
      failing.push({ id: s.id, name: s.name, problem: h === 'config' ? 'Thiếu cấu hình' : h === 'blocked' ? 'Bị chặn' : `HTTP ${s.last_http_status}`,
        reason: s.last_reason, subscribers: Number(s.subscribers) });
    }
  }
  // Sources tenants depend on first.
  failing.sort((a, b) => b.subscribers - a.subscribers);

  const used = new Map(usage.rows.map((u) => [u.tenant_id, Number(u.used)]));
  const tenantRows = await Promise.all(tenants.rows.map(async (t) => {
    const checks = t.status === 'active' ? await tenantReadiness(t.id) : [];
    const ai = { budget: Number(t.llm_monthly_token_budget), used: used.get(t.id) ?? 0 };
    return {
      id: t.id, name: t.name, slug: t.slug, status: t.status, signals: Number(t.signals), subscriptions: Number(t.subscriptions),
      ready: checks.filter((c) => c.status === 'ok').length, checks: checks.length,
      open: checks.filter((c) => c.status !== 'ok').map((c) => ({ id: c.id, title: c.title, status: c.status })),
      ai: { ...ai, share: ai.budget > 0 ? ai.used / ai.budget : null },
    };
  }));

  const scored = new Set(evals.rows.map((e) => e.pack_id));
  const packs = {
    drafts: defs.rows.filter((d) => d.status === 'draft').map((d) => ({ id: d.id, name: d.name })),
    unscored: listPacks().filter((p) => p.id !== 'referral' && !scored.has(p.id)).map((p) => ({ id: p.id, name: p.name ?? p.id })),
  };

  const todo: Todo[] = [];
  /** A 'todo' readiness check phrased as the missing step, not as the check's title. */
  const TODO_TEXT: Record<string, string> = {
    key: 'chưa có API key đang hoạt động',
    sources: 'chưa gắn nguồn nào',
    config: 'chưa khai báo đối tượng theo dõi',
  };
  for (const f of failing.slice(0, 5)) {
    todo.push({ tone: f.subscribers ? 'bad' : 'warn', text: `Nguồn “${f.name}”: ${f.problem.toLowerCase()}${f.subscribers ? `, ${f.subscribers} tenant đang dùng` : ''}`, href: `#/admin/sources/${f.id}` });
  }
  if (failing.length > 5) todo.push({ tone: 'warn', text: `Còn ${failing.length - 5} nguồn lỗi khác`, href: '#/admin/sources' });
  for (const t of tenantRows) {
    if (t.status !== 'active') continue;
    if (t.ai.share !== null && t.ai.share >= 1) todo.push({ tone: 'bad', text: `${t.name}: đã hết ngân sách AI tháng này`, href: `#/admin/tenants/${t.id}` });
    else if (t.ai.share !== null && t.ai.share >= 0.8) todo.push({ tone: 'warn', text: `${t.name}: đã dùng ${Math.round(t.ai.share * 100)}% ngân sách AI`, href: `#/admin/tenants/${t.id}` });
    const blocking = t.open.filter((c) => c.status === 'todo' && c.id !== 'signals');
    const h = hookHealth.get(t.id);
    if (h && Number(h.disabled)) todo.push({ tone: 'bad', text: `${t.name}: ${h.disabled} webhook đã tự tắt vì gửi lỗi liên tục`, href: `#/admin/tenants/${t.id}?tab=integration` });
    else if (h && Number(h.failed_24h)) todo.push({ tone: 'warn', text: `${t.name}: ${h.failed_24h} lần gửi webhook thất bại trong 24 giờ`, href: `#/admin/tenants/${t.id}?tab=integration` });
    if (blocking.length) todo.push({ tone: 'warn', text: `${t.name}: ${blocking.map((c) => TODO_TEXT[c.id] ?? c.title.toLowerCase()).join(', ')}`, href: `#/admin/tenants/${t.id}` });
  }
  const pendingSuggestions = Number(sugg.rows[0]?.n ?? 0);
  if (pendingSuggestions) todo.push({ tone: 'info', text: `${pendingSuggestions} nguồn gợi ý đang chờ duyệt`, href: '#/admin/suggestions' });
  for (const p of packs.drafts) todo.push({ tone: 'warn', text: `Pack “${p.name}” đang là bản nháp`, href: `#/admin/packs/${p.id}` });

  const a = activity.rows[0];
  return {
    activity: { documents: Number(a.documents), signals: Number(a.signals), fetches: Number(a.fetches), denied: Number(a.denied) },
    sources: { total: sources.rows.length, health, failing: failing.slice(0, 8) },
    tenants: tenantRows,
    packs,
    suggestions: { pending: pendingSuggestions },
    todo,
  };
}
