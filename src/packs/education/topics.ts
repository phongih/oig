import { fold } from './text.js';

/**
 * The 8 criteria of SNA's parent-review comparison report, plus 3 admissions
 * topics. Keyword rules run on diacritic-folded text, so they match Vietnamese
 * with or without accents.
 */
export const TOPICS = [
  { id: 'tuition', label: 'Học phí', re: /\b(hoc phi|bieu phi|phi nhap hoc|phi ghi danh|tuition|school fees?|uu dai|giam \d+ ?%|dong som|chiet khau)\b/ },
  { id: 'curriculum', label: 'Chương trình học', re: /\b(chuong trinh|giao trinh|curriculum|ib ?dp|ib diploma|igcse|a[- ]level|cambridge|wace|song ngu|bilingual|myp|pyp)\b/ },
  { id: 'facilities', label: 'Cơ sở vật chất', re: /\b(co so vat chat|csvc|khuon vien|campus|ho boi|phong lab|thu vien|facilit(y|ies)|nha thi dau)\b/ },
  { id: 'teachers', label: 'Đội ngũ giáo viên', re: /\b(giao vien|doi ngu|teachers?|faculty|giang vien|hieu truong|principal|head of school)\b/ },
  { id: 'outcomes', label: 'Đầu ra / Kết quả', re: /\b(dau ra|ket qua|diem ib|diem trung binh|tot nghiep|graduat\w*|university offers?|trung tuyen|do vao|thu khoa|exam results?|alumni)\b/ },
  { id: 'location', label: 'Vị trí / Đi lại', re: /\b(dia diem|co so moi|chuyen co so|doi co so|xe dua don|xe buyt|school bus|location|relocat\w*)\b/ },
  { id: 'class_size', label: 'Sĩ số lớp', re: /\b(si so|class size|hoc sinh moi lop|students per class)\b/ },
  { id: 'extracurricular', label: 'Hoạt động ngoại khóa', re: /\b(ngoai khoa|cau lac bo|\bclb\b|the thao|robotics|extracurricular|clubs?|trai he|summer camp)\b/ },
  { id: 'admissions', label: 'Tuyển sinh / Sự kiện', re: /\b(tuyen sinh|open ?day|ngay hoi|hoi thao|tham quan|ho so nhap hoc|han nop|admissions?|campus tour|ghi danh)\b/ },
  { id: 'scholarship', label: 'Học bổng', re: /\b(hoc bong|scholarships?|tai tro hoc phi)\b/ },
  { id: 'recruitment', label: 'Tuyển dụng', re: /\b(tuyen dung|career opportunit\w*|we are hiring|vacanc(y|ies)|job openings?|recruitment)\b/ },
] as const;

export type TopicId = (typeof TOPICS)[number]['id'];
export const TOPIC_IDS = TOPICS.map((t) => t.id) as TopicId[];

/**
 * Topics from the title count double; a keyword seen only once in the body is
 * not enough on its own (it is usually incidental), unless nothing else matched.
 */
export function detectTopics(text: string, title = ''): TopicId[] {
  const ft = fold(title), fb = fold(text);
  const scored = TOPICS.map((t) => {
    const g = new RegExp(t.re.source, 'g');
    return { id: t.id, score: 2 * (ft.match(g)?.length ?? 0) + (fb.match(g)?.length ?? 0) };
  }).filter((x) => x.score > 0).sort((a, b) => b.score - a.score);
  const strong = scored.filter((x) => x.score >= 2);
  return (strong.length ? strong : scored.slice(0, 1)).map((x) => x.id);
}

const NEG = /\b(lum xum|phan nan|that vong|te hai|khong tot|kem chat luong|bat cap|tang hoc phi|thieu minh bach|complain\w*|disappoint\w*|scandal)\b/;
const POS = /\b(hai long|tuyet voi|xuat sac|chat luong cao|tan tinh|uy tin|excellent|outstanding|satisf\w*)\b/;

export function detectSentiment(text: string): 'positive' | 'negative' | 'neutral' | 'mixed' {
  const f = fold(text);
  const n = NEG.test(f), p = POS.test(f);
  return n && p ? 'mixed' : n ? 'negative' : p ? 'positive' : 'neutral';
}

export interface Fact { label: string; value: string; context?: string }

/** Money amounts, percentages and dates, with a little context, for display. */
export function extractFacts(text: string, max = 8): Fact[] {
  const out: Fact[] = [];
  const seen = new Set<string>();
  // De-duplicate by the matched number itself, not its context (several facts can share a line).
  const push = (label: string, key: string, context: string) => {
    const k = `${label}:${key.replace(/\s+/g, '')}`;
    if (!seen.has(k) && out.length < max) {
      seen.add(k);
      out.push({ label, value: key.replace(/\s+/g, ' ').trim(), context: context.replace(/\s+/g, ' ').replace(/^[+-] /, '').trim() });
    }
  };
  const money = /(?:^|[^\w])((?:\d{1,3}(?:[.,]\d{3})+|\d+(?:[.,]\d+)?)\s*(?:tri[eệ]u|tr\b|t[yỷ]\b|t[yỷ] đ[oồ]ng|vn[dđ]|đ[oồ]ng|usd|\$))/giu;
  for (const m of text.matchAll(money)) push('Số tiền', m[1]!, ctx(text, m.index! + m[0].indexOf(m[1]!), m[1]!.length));
  for (const m of text.matchAll(/(\d{1,2}(?:[.,]\d)?\s?%)/g)) push('Tỷ lệ', m[1]!, ctx(text, m.index!, m[1]!.length));
  for (const m of text.matchAll(/\b(\d{1,2}\/\d{1,2}\/\d{4}|\d{1,2}\/\d{1,2}(?!\/))\b/g)) push('Ngày', m[1]!, ctx(text, m.index!, m[1]!.length));
  return out;
}

function ctx(text: string, i: number, len: number): string {
  const start = Math.max(0, text.lastIndexOf('\n', i) + 1, i - 60);
  const nl = text.indexOf('\n', i + len);
  const end = Math.min(text.length, nl === -1 ? Infinity : nl, i + len + 40);
  return `${start > 0 && text[start - 1] !== '\n' ? '…' : ''}${text.slice(start, end).trim()}${end < text.length && text[end] !== '\n' ? '…' : ''}`;
}
