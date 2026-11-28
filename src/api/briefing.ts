import { withTenant } from '../lib/db.js';
import { getPack } from '../packs/index.js';

/**
 * The tenant's weekly briefing ("Bản tin"): one plain sentence on what happened,
 * the signals waiting for a human, activity per watched organisation, and
 * whether collection and the AI budget are healthy. Read-only, under RLS.
 */

export type Segment = { text: string; mark?: boolean };

interface Row {
  id: string; pack_id: string; label: string; score: number | null; status: string; first_seen_at: Date; event_at: Date | null;
  payload: Record<string, any>;
}

const entityOf = (p: Record<string, any>) => (p.entity ?? p.school ?? null) as string | null;
const entityNameOf = (p: Record<string, any>) => (p.entityName ?? p.schoolName ?? entityOf(p)) as string | null;

/** Topic labels: from the signal (declarative packs) or the pack's evaluation spec (built-in packs). */
function labeller() {
  const cache = new Map<string, Record<string, string>>();
  return (packId: string, payload: Record<string, any>, topic: string): string => {
    const own = payload.topicLabels?.[topic];
    if (own) return own;
    if (!cache.has(packId)) {
      const t = getPack(packId)?.evaluation?.topics ?? [];
      cache.set(packId, Object.fromEntries(t.map((x) => [x.id, x.label])));
    }
    return cache.get(packId)![topic] ?? topic;
  };
}

const list = (names: string[]) => (names.length <= 1 ? names.join('') : `${names.slice(0, -1).join(', ')} và ${names[names.length - 1]}`);

/** "Tuần này có 5 signal mới, nhiều nhất về học phí (3 tin, ở AIS và BIS HCMC); 1 tin tiêu cực về SSIS." */
export function headline(days: number, rows: Row[], label: ReturnType<typeof labeller>): Segment[] {
  const period = days === 7 ? 'Tuần này' : `${days} ngày qua`;
  if (!rows.length) return [{ text: `${period} chưa có signal mới. OIG vẫn đang theo dõi các nguồn của bạn.` }];
  const out: Segment[] = [{ text: `${period} có ` }, { text: `${rows.length} signal mới`, mark: true }];

  const byTopic = new Map<string, { label: string; n: number; ents: Map<string, { name: string; n: number }> }>();
  for (const r of rows) {
    for (const t of (r.payload.topics ?? []) as string[]) {
      const k = `${r.pack_id}:${t}`;
      const cur = byTopic.get(k) ?? { label: label(r.pack_id, r.payload, t), n: 0, ents: new Map() };
      cur.n++;
      const e = entityOf(r.payload);
      if (e && e !== 'market') cur.ents.set(e, { name: entityNameOf(r.payload)!, n: (cur.ents.get(e)?.n ?? 0) + 1 });
      byTopic.set(k, cur);
    }
  }
  const top = [...byTopic.values()].sort((a, b) => b.n - a.n)[0];
  if (top && top.n > 1) {
    const ents = [...top.ents.values()].sort((a, b) => b.n - a.n || a.name.localeCompare(b.name, 'vi')).slice(0, 2).map((x) => x.name);
    out.push({ text: ', nhiều nhất về ' }, { text: `${top.label.toLowerCase()} (${top.n} tin)`, mark: true });
    if (ents.length) out.push({ text: `, ở ${list(ents)}` });
  }
  const neg = rows.filter((r) => r.payload.sentiment === 'negative');
  if (neg.length) {
    const ents = [...new Set(neg.map((r) => entityNameOf(r.payload)).filter((x): x is string => !!x && x !== 'market'))].slice(0, 2);
    out.push({ text: '; ' }, { text: `${neg.length} tin tiêu cực`, mark: true });
    if (ents.length) out.push({ text: ` về ${list(ents)}` });
  }
  out.push({ text: '.' });
  return out;
}

export async function briefing(tenantId: string, days: number) {
  return withTenant(tenantId, async (tx) => {
    const [win, queue, pending, sources, budget, used] = await Promise.all([
      tx.query(`SELECT id, pack_id, label, score, status, first_seen_at, event_at, payload FROM signals
                 WHERE first_seen_at >= now() - ($1::int * interval '1 day') ORDER BY first_seen_at DESC LIMIT 2000`, [days]),
      tx.query(`SELECT id, pack_id, label, score, status, first_seen_at, event_at, payload FROM signals
                 WHERE status = 'unverified' ORDER BY score DESC NULLS LAST, COALESCE(event_at, first_seen_at) DESC LIMIT 5`),
      tx.query(`SELECT count(*)::int AS n FROM signals WHERE status = 'unverified'`),
      tx.query(`SELECT count(*)::int AS n, max(s.last_fetched_at) AS last_fetched_at,
                       count(*) FILTER (WHERE NOT s.enabled)::int AS paused
                  FROM tenant_sources ts JOIN sources s ON s.id = ts.source_id WHERE ts.enabled`),
      tx.query('SELECT llm_monthly_token_budget AS budget FROM tenants'),
      tx.query(`SELECT COALESCE(sum(input_tokens + output_tokens), 0)::int AS used FROM llm_calls WHERE created_at >= date_trunc('month', now())`),
    ]);
    const label = labeller();
    const rows = win.rows as Row[];

    // Activity per watched organisation (signals without one, e.g. referral links, are left out).
    const ents = new Map<string, { id: string; name: string; packId: string; n: number; negative: number; topics: Map<string, { label: string; n: number }>; latest: { id: string; label: string; at: Date } }>();
    for (const r of rows) {
      const id = entityOf(r.payload);
      if (!id) continue;
      const key = `${r.pack_id}:${id}`;
      const e = ents.get(key) ?? { id, name: entityNameOf(r.payload)!, packId: r.pack_id, n: 0, negative: 0, topics: new Map(), latest: { id: r.id, label: r.label, at: r.first_seen_at } };
      e.n++;
      if (r.payload.sentiment === 'negative') e.negative++;
      for (const t of (r.payload.topics ?? []) as string[]) {
        const c = e.topics.get(t) ?? { label: label(r.pack_id, r.payload, t), n: 0 };
        c.n++; e.topics.set(t, c);
      }
      ents.set(key, e);
    }
    const entities = [...ents.values()]
      // The market bucket goes last; organisations by activity.
      // Ties: the one with negative news first (it needs attention), then by name.
      .sort((a, b) => (a.id === 'market' ? 1 : 0) - (b.id === 'market' ? 1 : 0) || b.n - a.n || b.negative - a.negative || a.name.localeCompare(b.name, 'vi'))
      .slice(0, 10)
      .map((e) => ({ ...e, topics: [...e.topics.entries()].map(([id, t]) => ({ id, ...t })).sort((a, b) => b.n - a.n) }));

    return {
      days,
      generatedAt: new Date().toISOString(),
      headline: headline(days, rows, label),
      counts: { new: rows.length, pending: pending.rows[0].n, negative: rows.filter((r) => r.payload.sentiment === 'negative').length },
      queue: queue.rows.map((r: Row) => ({
        id: r.id, packId: r.pack_id, label: r.label, title: r.payload.title ?? r.label, summary: r.payload.summary ?? null,
        entity: entityNameOf(r.payload), sentiment: r.payload.sentiment ?? null, at: r.event_at ?? r.first_seen_at,
        sourceName: r.payload.sourceName ?? null, documentUrl: r.payload.documentUrl ?? null,
        topics: ((r.payload.topics ?? []) as string[]).map((t) => label(r.pack_id, r.payload, t)),
        facts: ((r.payload.facts ?? []) as { label: string; value: string }[]).slice(0, 3),
      })),
      entities,
      health: {
        sources: sources.rows[0].n, paused: sources.rows[0].paused, lastFetchedAt: sources.rows[0].last_fetched_at,
        aiBudget: budget.rows[0]?.budget ?? 0, aiUsed: used.rows[0].used,
      },
    };
  });
}
