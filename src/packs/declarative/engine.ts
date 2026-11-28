import { z } from 'zod';
import type { DomainPack, NormalizedDocument, PackContext, SignalDraft } from '../../core/types.js';
import { redactPII } from '../../core/llm/redact.js';
import { lineDiff } from '../education/diff.js';
import { matchSchools, ownerByHost, slug, type School } from '../education/schools.js';
import { escapeRe, fold } from '../education/text.js';
import { extractFacts } from '../education/topics.js';
import type { PackManifest } from './manifest.js';

/**
 * Turns an oig.pack/v1 manifest into a DomainPack. Same pipeline as the
 * hand-written education pack, driven by data:
 *   gate (relevance keywords, privacy) → attribute (domain, then name/alias)
 *   → AI analysis when enabled and in budget → keyword rules as fallback.
 */

const MAX_INPUT_CHARS = 6000;
const SENTIMENTS = ['positive', 'negative', 'neutral', 'mixed'] as const;

/** Literal keyword list → one accent/case-insensitive, word-bounded matcher. */
export function keywordMatcher(words: string[]): ((folded: string) => number) | null {
  const parts = [...new Set(words.map((w) => fold(w).trim()).filter((w) => w.length >= 2))]
    .sort((a, b) => b.length - a.length).map(escapeRe);
  if (!parts.length) return null;
  const re = new RegExp(`(?:^|[^a-z0-9])(?:${parts.join('|')})(?=$|[^a-z0-9])`, 'g');
  return (folded) => folded.match(re)?.length ?? 0;
}

const configSchema = z.object({ entities: z.array(z.string().max(500)).max(300).optional() });

function parseEntityLines(lines: unknown): School[] {
  if (!Array.isArray(lines)) return [];
  const out: School[] = [];
  for (const raw of lines) {
    if (typeof raw !== 'string' || !raw.trim()) continue;
    const [name = '', domains = '', aliases = ''] = raw.split('|').map((x) => x.trim());
    if (!name) continue;
    const list = (s: string) => s.split(',').map((x) => x.trim()).filter(Boolean);
    out.push(toEntity(name, list(domains), list(aliases)));
  }
  return out;
}

function toEntity(name: string, domains: string[], aliases: string[]): School {
  return {
    id: slug(name), name,
    domains: domains.map((d) => d.toLowerCase().replace(/^https?:\/\//, '').replace(/^www\./, '').replace(/\/.*$/, '')).filter(Boolean),
    aliases: [...new Set([name, ...aliases])],
  };
}

function firstSentences(text: string, max = 240): string {
  const t = text.replace(/\s+/g, ' ').trim();
  if (t.length <= max) return t;
  const cut = t.slice(0, max);
  const end = Math.max(cut.lastIndexOf('. '), cut.lastIndexOf('! '), cut.lastIndexOf('? '));
  return end > 80 ? cut.slice(0, end + 1) : `${cut}…`;
}

type Analysis = {
  entity: School; topics: string[]; sentiment: string; kind: string; title: string; summary: string;
  facts: { label: string; value: string }[]; importance: number; method: 'llm' | 'rules';
};

export function createDeclarativePack(m: PackManifest): DomainPack {
  const market: School = { id: 'market', name: m.market.name, domains: [], aliases: [] };
  const defaults = m.entities.map((e) => toEntity(e.name, e.domains, e.aliases));
  const topicMatchers = m.topics.map((t) => ({ id: t.id, label: t.label, count: keywordMatcher(t.keywords)! }));
  const topicIds = m.topics.map((t) => t.id);
  const topicLabel = Object.fromEntries(m.topics.map((t) => [t.id, t.label]));
  const require = keywordMatcher(m.relevance.requireAny);
  const exclude = keywordMatcher(m.relevance.exclude);
  const marketWords = keywordMatcher(m.market.keywords);
  const pos = keywordMatcher(m.sentiment.positive);
  const neg = keywordMatcher(m.sentiment.negative);
  const marketTopics = new Set(m.market.topics);
  const major = m.version.split('.')[0];

  const entitiesFor = (config: Record<string, unknown>): School[] => {
    const own = parseEntityLines(configSchema.parse(config ?? {}).entities);
    const byId = new Map(defaults.map((e) => [e.id, e]));
    for (const e of own) byId.set(e.id, e); // a tenant line replaces the default with the same name
    return [...byId.values()];
  };

  /** Title hits count double; one incidental body hit alone is not enough (same rule as Pack 02). */
  function detectTopics(text: string, title: string): string[] {
    const ft = fold(title), fb = fold(text);
    const scored = topicMatchers.map((t) => ({ id: t.id, score: 2 * t.count(ft) + t.count(fb) }))
      .filter((x) => x.score > 0).sort((a, b) => b.score - a.score);
    const strong = scored.filter((x) => x.score >= 2);
    return (strong.length ? strong : scored.slice(0, 1)).map((x) => x.id);
  }
  function detectSentiment(text: string): string {
    const f = fold(text);
    const p = (pos?.(f) ?? 0) > 0, n = (neg?.(f) ?? 0) > 0;
    return p && n ? 'mixed' : n ? 'negative' : p ? 'positive' : 'neutral';
  }

  function rules(entity: School, text: string, title: string | null, changes?: { added: string[]; removed: string[] }): Analysis | null {
    const topics = detectTopics(text, title ?? '');
    if (!topics.length) return null;
    const head = title?.trim() || firstSentences(text, 90);
    return {
      entity, topics, sentiment: changes ? 'neutral' : detectSentiment(text), kind: 'other',
      title: changes ? `Thay đổi trên trang “${head}”` : head,
      summary: changes
        ? `Trang thay đổi so với lần thu thập trước: ${changes.added.length} dòng mới, ${changes.removed.length} dòng bị bỏ hoặc sửa.`
        : firstSentences(text),
      facts: extractFacts(changes ? changes.added.join('\n') : text).map(({ label, value }) => ({ label, value })),
      importance: 1, method: 'rules',
    };
  }

  const llmSchema = z.object({
    relevant: z.boolean(),
    entity: z.string().nullable().optional(),
    topics: z.array(z.string()).default([]),
    sentiment: z.enum(SENTIMENTS).default('neutral'),
    kind: z.enum(['official', 'press', 'community', 'other']).default('other'),
    title: z.string().max(200),
    summary: z.string().max(800),
    facts: z.array(z.object({ label: z.string().max(80), value: z.string().max(300) })).max(10).default([]),
    importance: z.number().int().min(1).max(3).default(2),
  });

  async function viaLlm(ctx: PackContext, entities: School[], candidate: School, doc: NormalizedDocument, text: string, changed: boolean): Promise<Analysis | null | 'fallback'> {
    if (!m.llm.enabled) return 'fallback';
    const list = [...entities, market].map((s) => `- ${s.id}: ${s.name}${s.aliases.length > 1 ? ` (còn gọi: ${s.aliases.slice(1).join(', ')})` : ''}`).join('\n');
    const system = [
      m.llm.instructions.trim() || `Bạn phân tích thông tin thị trường cho lĩnh vực: ${m.name}.`,
      'Chỉ dựa vào nội dung được cung cấp; không suy đoán. Trả về đúng một đối tượng JSON, không thêm chữ nào khác.',
      'Không đưa tên, số điện thoại hay email của cá nhân vào kết quả.',
      `Các chủ đề hợp lệ (dùng id): ${m.topics.map((t) => `${t.id}=${t.label}${t.hint ? ` (${t.hint})` : ''}`).join('; ')}.`,
      `Trường JSON: relevant (boolean: nội dung có thông tin hữu ích về một đối tượng trong danh sách hoặc về thị trường không), entity (id trong danh sách, "market" nếu là thông tin chung, hoặc null), topics (mảng id),`,
      'sentiment (positive|negative|neutral|mixed: thái độ của người viết với đối tượng), kind (official: đối tượng tự đăng; press: báo chí; community: ý kiến cộng đồng; other),',
      'title (≤ 90 ký tự, nêu điều quan trọng nhất), summary (tối đa 2 câu), facts (mảng {label, value}: con số, ngày, mức giá; giữ nguyên con số),',
      `importance (1 thấp, 2 vừa, 3 cao${m.llm.importance.trim() ? `: ${m.llm.importance.trim()}` : ''}).`,
    ].join('\n');
    const prompt = [
      `${m.entityLabel} đang theo dõi:\n${list}`,
      `Gợi ý từ quy tắc: có thể là "${candidate.id}".`,
      `Nguồn: ${ctx.source.name} (${ctx.source.url})`,
      doc.canonicalUrl ? `Địa chỉ bài: ${doc.canonicalUrl}` : '',
      doc.publishedAt ? `Ngày đăng: ${doc.publishedAt.toISOString().slice(0, 10)}` : '',
      changed ? 'Đây là PHẦN THAY ĐỔI của một trang đang được theo dõi so với phiên bản trước (dòng "+" là thêm, "-" là bỏ). Tóm tắt điều đã thay đổi.' : '',
      `Tiêu đề: ${doc.title ?? '(không có)'}`,
      `Nội dung:\n${text.slice(0, MAX_INPUT_CHARS)}`,
    ].filter(Boolean).join('\n\n');
    const r = await ctx.llm.complete({ task: `pack.${m.id}.analyze.v${major}`, system, prompt, json: true, maxOutputTokens: 900 });
    if (r.status !== 'ok') return 'fallback';
    const parsed = llmSchema.safeParse(r.json);
    if (!parsed.success) return 'fallback';
    const a = parsed.data;
    if (!a.relevant) return null;
    const topics = a.topics.filter((t) => topicIds.includes(t));
    if (!topics.length) return null;
    return {
      entity: [...entities, market].find((s) => s.id === a.entity) ?? candidate,
      topics, sentiment: a.sentiment, kind: a.kind, title: a.title.trim(), summary: a.summary.trim(),
      facts: a.facts, importance: a.importance, method: 'llm',
    };
  }

  return {
    id: m.id,
    version: m.version,
    name: m.name,
    description: m.description || m.name,
    declarative: true,
    sector: m.sector,
    usesLlm: m.llm.enabled,
    expireUnverifiedAfterHours: m.expireUnverifiedAfterHours,
    configFields: [{
      name: 'entities', type: 'lines',
      label: `${m.entityLabel} thêm cho tenant này (mỗi dòng: Tên | domain | tên gọi khác)`,
      help: defaults.length
        ? `Pack đã có sẵn ${defaults.length} đối tượng. Dòng trùng tên sẽ thay cho đối tượng có sẵn.`
        : 'Bài viết từ domain của đối tượng, hoặc nhắc tên đối tượng, được gán cho đối tượng đó.',
    }],

    validateConfig(config) {
      return configSchema.parse(config ?? {});
    },

    evaluation: {
      entities: (config) => [...entitiesFor(config), market].map((e) => ({ id: e.id, name: e.name })),
      topics: m.topics.map((t) => ({ id: t.id, label: t.label })),
      sentiments: [
        { id: 'positive', label: 'Tích cực' }, { id: 'neutral', label: 'Trung tính' },
        { id: 'negative', label: 'Tiêu cực' }, { id: 'mixed', label: 'Lẫn lộn' },
      ],
      predict(drafts) {
        const p = drafts[0]?.payload as { entity?: string; topics?: string[]; sentiment?: string; method?: string } | undefined;
        if (!p) return { relevant: false, entity: null, topics: [], sentiment: null };
        return { relevant: true, entity: p.entity ?? null, topics: p.topics ?? [], sentiment: p.sentiment ?? null, method: p.method };
      },
    },

    async classify(doc, ctx): Promise<SignalDraft[]> {
      if (doc.nearDuplicateOf) return [];

      let text = doc.bodyText;
      let changes: { added: string[]; removed: string[] } | undefined;
      if (ctx.source.kind === 'http') {
        if (!doc.previous) return [];
        changes = lineDiff(doc.previous.bodyText, doc.bodyText);
        if (!changes.added.length && !changes.removed.length) return [];
        text = [...changes.added.map((l) => `+ ${l}`), ...changes.removed.map((l) => `- ${l}`)].join('\n');
      }

      const full = `${doc.title ?? ''}\n${doc.bodyText}`;
      const folded = fold(full);
      if (m.privacy.skipIfContactInfo && redactPII(text) !== text) return [];
      if (exclude && exclude(folded) > 0) return [];
      const entities = entitiesFor(ctx.config);
      // An item from a tracked organisation's own site is relevant by definition.
      if (require && require(folded) === 0 && !ownerByHost(entities, doc.canonicalUrl, ctx.source.url)) return [];

      const { primary, mentioned } = matchSchools(entities, full, doc.canonicalUrl, ctx.source.url);
      const isMarket = mentioned.length > 1 || (marketWords ? marketWords(folded) > 0 : false)
        || (!entities.length && (!!require || topicMatchers.some((t) => t.count(folded) > 0)));
      const candidate = primary ?? (isMarket ? market : null);
      if (!candidate) return [];

      const llm = await viaLlm(ctx, entities, candidate, doc, text, !!changes);
      const a = llm === 'fallback' ? rules(candidate, text, doc.title, changes) : llm;
      if (!a) return [];
      if (a.entity.id === 'market' && marketTopics.size && !a.topics.some((t) => marketTopics.has(t))) return [];

      const clean = (s: string) => redactPII(s);
      return [{
        type: 'entity_update',
        signalKey: `doc:${doc.id}`,
        label: clean(`${a.entity.name}: ${a.title}`),
        score: a.importance / 3,
        eventAt: doc.publishedAt ?? doc.firstSeenAt,
        context: clean(a.summary),
        payload: {
          entity: a.entity.id,
          entityName: a.entity.name,
          entityLabel: m.entityLabel,
          mentions: mentioned.map((x) => x.id),
          topics: a.topics,
          topicLabels: Object.fromEntries(a.topics.map((t) => [t, topicLabel[t]])),
          sentiment: a.sentiment,
          contentKind: a.kind,
          title: clean(a.title),
          summary: clean(a.summary),
          facts: a.facts.map((f) => ({ label: f.label, value: clean(f.value) })),
          importance: a.importance,
          method: a.method,
          packName: m.name,
          changes: changes ? { added: changes.added.slice(0, 15).map(clean), removed: changes.removed.slice(0, 15).map(clean), since: doc.previous?.firstSeenAt.toISOString() } : undefined,
          documentUrl: doc.canonicalUrl,
          documentTitle: doc.title,
          sourceName: ctx.source.name,
          publishedAt: doc.publishedAt?.toISOString() ?? null,
          language: doc.language,
        },
      }];
    },
  };
}
