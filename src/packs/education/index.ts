import { z } from 'zod';
import type { DomainPack, NormalizedDocument, PackContext, SignalDraft } from '../../core/types.js';
import { lineDiff } from './diff.js';
import { looksLikeMarketNews, MARKET, matchSchools, parseSchools, type School } from './schools.js';
import { detectSentiment, detectTopics, extractFacts, TOPIC_IDS, TOPICS, type TopicId } from './topics.js';

/**
 * Pack 02 — Education Market Intelligence.
 *
 * One signal per relevant document (or per changed version of a watched page):
 * which school, which of the 11 topics (SNA's 8 review criteria + admissions,
 * scholarship, recruitment), sentiment, a short Vietnamese summary and
 * extracted facts. Uses the tenant's LLM budget when available; otherwise
 * falls back to keyword rules. `payload.method` records which was used.
 */

const MAX_INPUT_CHARS = 6000;

const configSchema = z.object({
  schools: z.array(z.string().max(500)).max(100).optional(),
});

const llmSchema = z.object({
  relevant: z.boolean(),
  school: z.string().nullable().optional(),
  topics: z.array(z.string()).default([]),
  sentiment: z.enum(['positive', 'negative', 'neutral', 'mixed']).default('neutral'),
  kind: z.enum(['official', 'press', 'parent', 'other']).default('other'),
  title: z.string().max(200),
  summary: z.string().max(800),
  facts: z.array(z.object({ label: z.string().max(80), value: z.string().max(300) })).max(10).default([]),
  importance: z.number().int().min(1).max(3).default(2),
});

type Analysis = {
  school: School; topics: TopicId[]; sentiment: string; kind: string; title: string; summary: string;
  facts: { label: string; value: string }[]; importance: number; method: 'llm' | 'rules'; model?: string;
};

const topicLabel = (id: string) => TOPICS.find((t) => t.id === id)?.label ?? id;

function firstSentences(text: string, max = 240): string {
  const t = text.replace(/\s+/g, ' ').trim();
  if (t.length <= max) return t;
  const cut = t.slice(0, max);
  const end = Math.max(cut.lastIndexOf('. '), cut.lastIndexOf('! '), cut.lastIndexOf('? '));
  return (end > 80 ? cut.slice(0, end + 1) : cut) + (end > 80 ? '' : '…');
}

function rules(school: School, text: string, title: string | null, changes?: { added: string[]; removed: string[] }): Analysis | null {
  const topics = detectTopics(text, title ?? '');
  if (!topics.length) return null;
  const head = title?.trim() || firstSentences(text, 90);
  const summary = changes
    ? `Trang thay đổi so với lần thu thập trước: ${changes.added.length} dòng mới, ${changes.removed.length} dòng bị bỏ hoặc sửa. Xem chi tiết bên dưới.`
    : firstSentences(text);
  return {
    school, topics, sentiment: changes ? 'neutral' : detectSentiment(text), kind: 'other',
    title: changes ? `Thay đổi trên trang “${head}”` : head,
    summary, facts: extractFacts(changes ? changes.added.join('\n') : text),
    importance: topics.includes('tuition') || topics.includes('admissions') ? 2 : 1,
    method: 'rules',
  };
}

async function viaLlm(ctx: PackContext, schools: School[], candidate: School, doc: NormalizedDocument, text: string, changed: boolean): Promise<Analysis | null | 'fallback'> {
  const list = [...schools, MARKET].map((s) => `- ${s.id}: ${s.name}${s.aliases.length > 1 ? ` (còn gọi: ${s.aliases.slice(1).join(', ')})` : ''}`).join('\n');
  const system = [
    'Bạn phân tích thông tin thị trường giáo dục phổ thông tại Việt Nam cho bộ phận tuyển sinh của một trường quốc tế.',
    'Chỉ dựa vào nội dung được cung cấp; không suy đoán. Trả về đúng một đối tượng JSON, không thêm chữ nào khác.',
    `Các chủ đề hợp lệ (dùng id): ${TOPIC_IDS.map((id) => `${id}=${topicLabel(id)}`).join('; ')}.`,
    'Trường JSON: relevant (boolean: nội dung có thông tin hữu ích về một trường trong danh sách hoặc thị trường trường quốc tế/song ngữ không),',
    'school (id trong danh sách, hoặc "market" nếu là thông tin chung của thị trường, hoặc null), topics (mảng id), sentiment (positive|negative|neutral|mixed: thái độ của người viết với trường),',
    'kind (official: trường tự đăng; press: báo chí; parent: ý kiến phụ huynh; other), title (tiếng Việt, ≤ 90 ký tự, nêu điều quan trọng nhất),',
    'summary (tiếng Việt, tối đa 2 câu), facts (mảng {label, value}: mức phí, % thay đổi, ngày, hạn chót, chỉ tiêu; giữ nguyên con số), importance (1 thấp, 2 vừa, 3 cao: thay đổi học phí, hạn tuyển sinh, học bổng lớn, sự cố).',
  ].join('\n');
  const prompt = [
    `Danh sách trường theo dõi:\n${list}`,
    `Gợi ý từ quy tắc: có thể là "${candidate.id}".`,
    `Nguồn: ${ctx.source.name} (${ctx.source.url})`,
    doc.canonicalUrl ? `Địa chỉ bài: ${doc.canonicalUrl}` : '',
    doc.publishedAt ? `Ngày đăng: ${doc.publishedAt.toISOString().slice(0, 10)}` : '',
    changed ? 'Đây là PHẦN THAY ĐỔI của một trang đang được theo dõi so với phiên bản trước (dòng "+" là thêm, "-" là bỏ). Tóm tắt điều đã thay đổi.' : '',
    `Tiêu đề: ${doc.title ?? '(không có)'}`,
    `Nội dung:\n${text.slice(0, MAX_INPUT_CHARS)}`,
  ].filter(Boolean).join('\n\n');

  const r = await ctx.llm.complete({ task: 'education.analyze.v1', system, prompt, json: true, maxOutputTokens: 900 });
  if (r.status !== 'ok') return 'fallback';
  const parsed = llmSchema.safeParse(r.json);
  if (!parsed.success) return 'fallback';
  const a = parsed.data;
  if (!a.relevant) return null;
  const school = [...schools, MARKET].find((s) => s.id === a.school) ?? candidate;
  const topics = a.topics.filter((t): t is TopicId => (TOPIC_IDS as string[]).includes(t));
  if (!topics.length) return null;
  return {
    school, topics, sentiment: a.sentiment, kind: a.kind, title: a.title.trim(), summary: a.summary.trim(),
    facts: a.facts, importance: a.importance, method: 'llm',
  };
}

export const educationPack: DomainPack = {
  id: 'education',
  version: '1.0.0',
  name: 'Thị trường giáo dục',
  sector: 'Giáo dục',
  usesLlm: true,
  description: 'Thị trường giáo dục: học phí, tuyển sinh, học bổng, chương trình và các tiêu chí đánh giá trường của đối thủ.',
  configFields: [{
    name: 'schools', type: 'lines',
    label: 'Trường theo dõi (mỗi dòng: Tên | domain | tên gọi khác)',
    help: 'Ví dụ: SSIS | ssis.edu.vn | Saigon South International School, Nam Sài Gòn. Bài viết từ domain của trường, hoặc nhắc tên trường, được gán cho trường đó.',
  }],

  evaluation: {
    entities: (config) => [...parseSchools(configSchema.parse(config ?? {}).schools), MARKET].map((s) => ({ id: s.id, name: s.name })),
    topics: TOPICS.map((t) => ({ id: t.id, label: t.label })),
    sentiments: [
      { id: 'positive', label: 'Tích cực' }, { id: 'neutral', label: 'Trung tính' },
      { id: 'negative', label: 'Tiêu cực' }, { id: 'mixed', label: 'Lẫn lộn' },
    ],
    predict(drafts) {
      const p = drafts[0]?.payload as { school?: string; topics?: string[]; sentiment?: string; method?: string } | undefined;
      if (!p) return { relevant: false, entity: null, topics: [], sentiment: null };
      return { relevant: true, entity: p.school ?? null, topics: p.topics ?? [], sentiment: p.sentiment ?? null, method: p.method };
    },
  },

  validateConfig(config) {
    const c = configSchema.parse(config ?? {});
    if (c.schools && parseSchools(c.schools).length === 0) throw new Error('schools: cần ít nhất một dòng có tên trường');
    return c;
  },

  async classify(doc, ctx): Promise<SignalDraft[]> {
    // Repeats of a story already seen elsewhere add nothing new.
    if (doc.nearDuplicateOf) return [];

    // A watched page: the first version is the baseline; later versions report what changed.
    let text = doc.bodyText;
    let changes: { added: string[]; removed: string[] } | undefined;
    if (ctx.source.kind === 'http') {
      if (!doc.previous) return [];
      changes = lineDiff(doc.previous.bodyText, doc.bodyText);
      if (!changes.added.length && !changes.removed.length) return [];
      text = [...changes.added.map((l) => `+ ${l}`), ...changes.removed.map((l) => `- ${l}`)].join('\n');
    }

    const schools = parseSchools(configSchema.parse(ctx.config ?? {}).schools);
    const full = `${doc.title ?? ''}\n${doc.bodyText}`;
    const { primary, mentioned } = matchSchools(schools, full, doc.canonicalUrl, ctx.source.url);
    const candidate = primary ?? (mentioned.length > 1 || looksLikeMarketNews(full) ? MARKET : null);
    if (!candidate) return []; // not about a watched school or the market: no tokens spent

    let analysis: Analysis | null;
    const llm = await viaLlm(ctx, schools, candidate, doc, text, !!changes);
    analysis = llm === 'fallback' ? rules(candidate, text, doc.title, changes) : llm;
    if (!analysis) return [];
    if (analysis.school.id === 'market' && !analysis.topics.some((t) => ['tuition', 'admissions', 'scholarship', 'curriculum'].includes(t))) return [];

    return [{
      type: 'school_update',
      signalKey: `doc:${doc.id}`,
      label: `${analysis.school.name}: ${analysis.title}`,
      score: analysis.importance / 3,
      eventAt: doc.publishedAt ?? doc.firstSeenAt,
      context: analysis.summary,
      payload: {
        school: analysis.school.id,
        schoolName: analysis.school.name,
        mentions: mentioned.map((m) => m.id),
        topics: analysis.topics,
        sentiment: analysis.sentiment,
        contentKind: analysis.kind,
        title: analysis.title,
        summary: analysis.summary,
        facts: analysis.facts,
        importance: analysis.importance,
        method: analysis.method,
        changes: changes ? { added: changes.added.slice(0, 15), removed: changes.removed.slice(0, 15), since: doc.previous?.firstSeenAt.toISOString() } : undefined,
        documentUrl: doc.canonicalUrl,
        documentTitle: doc.title,
        sourceName: ctx.source.name,
        publishedAt: doc.publishedAt?.toISOString() ?? null,
        language: doc.language,
      },
    }];
  },
};
