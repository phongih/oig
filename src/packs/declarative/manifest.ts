import { z } from 'zod';

/**
 * oig.pack/v1: a Domain Pack described as data. No code, no regular
 * expressions: keywords are matched literally (accent- and case-insensitive),
 * so an imported pack cannot run arbitrary logic or hang the worker.
 */
export const PACK_FORMAT = 'oig.pack/v1';

const kw = z.string().trim().min(2).max(80);
const kws = (max: number) => z.array(kw).max(max);

const evalLabel = z.object({
  relevant: z.boolean(),
  unsure: z.boolean().optional(),
  entity: z.string().max(100).nullable().default(null),
  topics: z.array(z.string().max(60)).max(30).default([]),
  sentiment: z.enum(['positive', 'negative', 'neutral', 'mixed']).nullable().default(null),
  event: z.string().max(80).nullable().optional(),
  note: z.string().max(1000).optional(),
}).strict();

export const manifestSchema = z.object({
  format: z.literal(PACK_FORMAT),
  id: z.string().regex(/^[a-z][a-z0-9-]{2,40}$/, 'id: chữ thường, số và dấu gạch ngang, 3–41 ký tự, bắt đầu bằng chữ'),
  version: z.string().regex(/^\d+\.\d+\.\d+$/, 'version dạng 1.0.0'),
  name: z.string().trim().min(1).max(100),
  description: z.string().max(500).default(''),
  /** Sector given to the pack's starter sources (and suggested for eval sets). */
  sector: z.string().trim().max(60).optional(),
  /** What the tracked organisations are called in the console, e.g. "Dự án / Chủ đầu tư". */
  entityLabel: z.string().trim().min(1).max(60).default('Đối tượng theo dõi'),
  /** Default watch list; each tenant can add its own in the pack settings. */
  entities: z.array(z.object({
    name: z.string().trim().min(1).max(120),
    domains: z.array(z.string().trim().max(120)).max(10).default([]),
    aliases: kws(20).default([]),
  }).strict()).max(300).default([]),
  /** Items about the sector as a whole (several organisations, or market keywords). */
  market: z.object({
    name: z.string().trim().min(1).max(60).default('Thị trường chung'),
    keywords: kws(200).default([]),
    /** Market items only become signals when they touch one of these topics (empty: any topic). */
    topics: z.array(z.string()).max(40).default([]),
  }).strict().default({ name: 'Thị trường chung', keywords: [], topics: [] }),
  topics: z.array(z.object({
    id: z.string().regex(/^[a-z][a-z0-9_]{1,40}$/, 'topic id: chữ thường, số, gạch dưới'),
    label: z.string().trim().min(1).max(60),
    keywords: kws(200).min(1),
    /** Shown to the AI to separate close topics. */
    hint: z.string().max(300).optional(),
  }).strict()).min(1).max(40),
  relevance: z.object({
    /** At least one must appear, or the item is ignored before any AI call. */
    requireAny: kws(300).default([]),
    /** Any of these: ignored. */
    exclude: kws(300).default([]),
  }).strict().default({ requireAny: [], exclude: [] }),
  sentiment: z.object({ positive: kws(200).default([]), negative: kws(200).default([]) }).strict()
    .default({ positive: [], negative: [] }),
  privacy: z.object({
    /** Drop items containing a phone number or e-mail (e.g. classified listings, broker ads). */
    skipIfContactInfo: z.boolean().default(false),
  }).strict().default({ skipIfContactInfo: false }),
  llm: z.object({
    enabled: z.boolean().default(true),
    /** Who the analysis is for and what matters; written in the language of the market. */
    instructions: z.string().max(4000).default(''),
    /** What makes an item importance 3 (high) vs 1 (low). */
    importance: z.string().max(1000).default(''),
  }).strict().default({ enabled: true, instructions: '', importance: '' }),
  expireUnverifiedAfterHours: z.number().int().min(1).max(24 * 365).optional(),
  /** Starter sources (oig.sources/v1 rows). */
  sources: z.array(z.record(z.string(), z.unknown())).max(500).default([]),
  /** Optional labelled examples, imported as an evaluation set. */
  evaluation: z.object({
    items: z.array(z.object({
      title: z.string().max(500).optional(),
      body: z.string().min(1).max(50_000),
      url: z.url({ protocol: /^https?$/ }).optional(),
      sourceName: z.string().max(200).optional(),
      label: evalLabel,
    }).strict()).max(500),
  }).strict().optional(),
}).strict().superRefine((m, ctx) => {
  const ids = new Set<string>();
  for (const [i, t] of m.topics.entries()) {
    if (ids.has(t.id)) ctx.addIssue({ code: 'custom', path: ['topics', i, 'id'], message: `topic id '${t.id}' bị trùng` });
    ids.add(t.id);
  }
  for (const [i, t] of m.market.topics.entries()) {
    if (!ids.has(t)) ctx.addIssue({ code: 'custom', path: ['market', 'topics', i], message: `'${t}' không phải topic id đã khai báo` });
  }
  for (const [i, it] of (m.evaluation?.items ?? []).entries()) {
    for (const t of it.label.topics) if (!ids.has(t)) ctx.addIssue({ code: 'custom', path: ['evaluation', 'items', i, 'label', 'topics'], message: `'${t}' không phải topic id đã khai báo` });
  }
});

export type PackManifest = z.infer<typeof manifestSchema>;

/** Non-blocking advice shown in the import preview. */
export function manifestWarnings(m: PackManifest): string[] {
  const w: string[] = [];
  const owner = new Map<string, string>();
  for (const t of m.topics) {
    for (const k of t.keywords) {
      const f = k.toLowerCase();
      const o = owner.get(f);
      if (o && o !== t.id) w.push(`Từ khoá “${k}” có ở cả chủ đề ${o} và ${t.id}`);
      owner.set(f, t.id);
    }
    if (t.keywords.length < 3) w.push(`Chủ đề “${t.label}” chỉ có ${t.keywords.length} từ khoá; quy tắc có thể bỏ sót nhiều`);
  }
  if (!m.entities.length) w.push('Chưa khai báo đối tượng theo dõi: mọi tin liên quan sẽ được xếp vào thị trường chung (tenant có thể tự thêm danh sách)');
  if (!m.relevance.requireAny.length && !m.entities.length && !m.market.keywords.length) w.push('Không có từ khoá lọc liên quan: mọi tin của nguồn được gắn đều sẽ được phân tích');
  if (m.llm.enabled && !m.llm.instructions.trim()) w.push('AI đang bật nhưng chưa có hướng dẫn (llm.instructions)');
  if (!m.evaluation?.items.length) w.push('Chưa có tin mẫu có nhãn; nên tạo bộ đánh giá trước khi bật cho tenant');
  return w;
}
