import type { Tx } from '../../lib/db.js';
import type { Source } from '../types.js';

export function rowToSource(r: any): Source {
  return {
    id: r.id,
    kind: r.kind,
    category: r.category,
    name: r.name,
    url: r.url,
    host: r.host,
    enabled: r.enabled,
    fetchIntervalMinutes: r.fetch_interval_minutes,
    minIntervalMs: r.min_interval_ms,
    allowBrowser: r.allow_browser,
    respectRobots: r.respect_robots,
    retentionDays: r.retention_days,
    config: r.config ?? {},
  };
}

export async function getSource(q: Pick<Tx, 'query'>, id: string): Promise<Source | null> {
  const { rows } = await q.query('SELECT * FROM sources WHERE id = $1', [id]);
  return rows[0] ? rowToSource(rows[0]) : null;
}
