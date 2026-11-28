/**
 * Source lists as files: parse CSV or JSON into source drafts, and export
 * registered sources back to the same JSON shape (`oig.sources/v1`), so a list
 * can move between environments or ship with a Domain Pack as starter sources.
 *
 * Parsing only shapes rows; validation (schema, adapters, duplicates) happens
 * in the import route, against the same rules as creating one source by hand.
 */

export const SOURCE_FILE_FORMAT = 'oig.sources/v1';
export const MAX_IMPORT_ROWS = 500;

export type RawRow = Record<string, unknown>;

/** CSV header aliases (English, Vietnamese with or without accents). */
const ALIASES: Record<string, string> = {
  name: 'name', ten: 'name', 'tên': 'name', 'ten nguon': 'name', 'tên nguồn': 'name',
  url: 'url', link: 'url', 'dia chi': 'url', 'địa chỉ': 'url',
  kind: 'kind', loai: 'kind', 'loại': 'kind',
  category: 'category', nhom: 'category', 'nhóm': 'category',
  sector: 'sector', nganh: 'sector', 'ngành': 'sector',
  interval: 'fetchIntervalMinutes', fetchintervalminutes: 'fetchIntervalMinutes', 'chu ky': 'fetchIntervalMinutes', 'chu kỳ': 'fetchIntervalMinutes', phut: 'fetchIntervalMinutes', 'phút': 'fetchIntervalMinutes',
  terms: 'termsNotes', termsnotes: 'termsNotes', 'dieu khoan': 'termsNotes', 'điều khoản': 'termsNotes', 'ghi chu dieu khoan': 'termsNotes',
  selector: 'selector', 'vung noi dung': 'selector',
  retentiondays: 'retentionDays', retention: 'retentionDays',
};

/** RFC 4180-style CSV: quoted fields, doubled quotes, CRLF; ',' or ';' or tab, picked from the header line. */
export function parseCsv(text: string): string[][] {
  const src = text.replace(/^﻿/, '');
  const head = src.slice(0, src.search(/\r?\n|$/));
  const counts = [',', ';', '\t'].map((d) => [d, head.split(d).length] as const).sort((a, b) => b[1] - a[1]);
  const delim = counts[0]![0];
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let quoted = false;
  for (let i = 0; i < src.length; i++) {
    const c = src[i]!;
    if (quoted) {
      if (c === '"') {
        if (src[i + 1] === '"') { field += '"'; i++; } else quoted = false;
      } else field += c;
    } else if (c === '"' && field === '') quoted = true;
    else if (c === delim) { row.push(field); field = ''; }
    else if (c === '\n' || c === '\r') {
      if (c === '\r' && src[i + 1] === '\n') i++;
      row.push(field); field = '';
      if (row.some((x) => x.trim() !== '')) rows.push(row);
      row = [];
    } else field += c;
  }
  row.push(field);
  if (row.some((x) => x.trim() !== '')) rows.push(row);
  return rows;
}

function csvToRows(text: string): RawRow[] {
  const [header, ...body] = parseCsv(text);
  if (!header) return [];
  const keys = header.map((h) => ALIASES[h.trim().toLowerCase()] ?? h.trim());
  if (!keys.includes('url')) throw new Error('File CSV cần có cột "url" (hoặc "địa chỉ") ở dòng đầu');
  return body.map((cells) => {
    const o: RawRow = {};
    keys.forEach((k, i) => { const v = cells[i]?.trim(); if (v) o[k] = v; });
    return o;
  });
}

/** Accepts the oig.sources/v1 envelope, a bare JSON array, or CSV with a header row. */
export function parseSourceFile(text: string): { format: 'json' | 'csv'; rows: RawRow[] } {
  const t = text.trim();
  if (!t) throw new Error('File trống');
  let rows: RawRow[];
  let format: 'json' | 'csv';
  if (t.startsWith('{') || t.startsWith('[')) {
    let data: unknown;
    try { data = JSON.parse(t); } catch { throw new Error('JSON không hợp lệ'); }
    const list = Array.isArray(data) ? data : (data as { sources?: unknown }).sources;
    if (!Array.isArray(list)) throw new Error('JSON cần là một mảng nguồn, hoặc đối tượng có trường "sources"');
    rows = list.map((x) => (x && typeof x === 'object' && !Array.isArray(x) ? (x as RawRow) : { __invalid: true }));
    format = 'json';
  } else {
    rows = csvToRows(t);
    format = 'csv';
  }
  if (rows.length > MAX_IMPORT_ROWS) throw new Error(`Tối đa ${MAX_IMPORT_ROWS} nguồn mỗi lần nhập (file có ${rows.length})`);
  return { format, rows };
}

/** Feed-looking URLs default to RSS, anything else to a watched page. */
export function guessKind(url: string): 'rss' | 'http' {
  return /(\/feed\/?$|\/rss|\.rss\b|\.xml\b|atom|[?&]feed=)/i.test(url) ? 'rss' : 'http';
}

/** Shape one raw row into the body of POST /sources (validated by the caller). */
export function toSourceDraft(row: RawRow, defaults: { sector?: string | null }): RawRow {
  if (row.__invalid) return row;
  const out: RawRow = { ...row };
  const url = typeof out.url === 'string' ? out.url.trim() : out.url;
  out.url = url;
  if (!out.kind && typeof url === 'string') out.kind = guessKind(url);
  if (typeof out.kind === 'string') out.kind = out.kind.trim().toLowerCase();
  if (typeof out.category === 'string') out.category = out.category.trim().toLowerCase();
  if (!out.name && typeof url === 'string') {
    try { out.name = new URL(url).host.replace(/^www\./, ''); } catch { /* left for validation */ }
  }
  for (const k of ['fetchIntervalMinutes', 'retentionDays', 'minIntervalMs'] as const) {
    if (typeof out[k] === 'string' && (out[k] as string).trim() !== '') out[k] = Number(out[k]);
  }
  if (typeof out.respectRobots === 'string') out.respectRobots = !/^(false|0|no|khong|không)$/i.test(out.respectRobots);
  if (typeof out.selector === 'string') {
    out.config = { ...(out.config as RawRow | undefined), selector: out.selector };
  }
  delete out.selector;
  if (out.sector === undefined && defaults.sector) out.sector = defaults.sector;
  // Fields an export carries but an import must not set.
  for (const k of ['id', 'enabled', 'host', 'createdAt', 'created_at', 'lastFetchedAt']) delete out[k];
  return out;
}

const SECRETISH = /(secret|token|password|passwd|api[-_]?key|authorization|cookie|credential)/i;

/** Drop anything that looks like a credential before a config leaves the system. */
export function scrubConfig(config: unknown): Record<string, unknown> {
  if (!config || typeof config !== 'object' || Array.isArray(config)) return {};
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(config)) {
    if (SECRETISH.test(k)) continue;
    out[k] = v && typeof v === 'object' && !Array.isArray(v) ? scrubConfig(v) : v;
  }
  return out;
}

export function exportSourceRow(s: Record<string, any>) {
  return {
    name: s.name, url: s.url, kind: s.kind, category: s.category, sector: s.sector ?? undefined,
    fetchIntervalMinutes: s.fetch_interval_minutes, minIntervalMs: s.min_interval_ms ?? undefined,
    retentionDays: s.retention_days, termsNotes: s.terms_notes ?? undefined, respectRobots: s.respect_robots,
    config: scrubConfig(s.config),
  };
}
