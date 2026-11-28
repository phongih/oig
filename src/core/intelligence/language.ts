import { francAll } from 'franc-min';

const ISO3_TO_1: Record<string, string> = {
  vie: 'vi', eng: 'en', cmn: 'zh', jpn: 'ja', kor: 'ko', fra: 'fr', deu: 'de', spa: 'es',
  tha: 'th', ind: 'id', zlm: 'ms', rus: 'ru', por: 'pt', ita: 'it', nld: 'nl', arb: 'ar', hin: 'hi',
};

export interface LanguageGuess {
  /** ISO 639-1 where known, else ISO 639-3; 'und' when undetermined. */
  language: string;
  /** 0..1 margin between the best and second-best candidate. */
  confidence: number;
}

const MIN_CHARS = 20;

/** Vietnamese diacritics are near-unique among Latin scripts; used to firm up short texts. */
const VI_MARKS = /[ăâđêôơưạảấầẩẫậắằẳẵặẹẻẽếềểễệỉịọỏốồổỗộớờởỡợụủứừửữựỳỵỷỹ]/gi;

export function detectLanguage(title: string | null, body: string): LanguageGuess {
  const text = `${title ?? ''}\n${body}`.slice(0, 5000);
  const letters = text.replace(/[^\p{L}]/gu, '');
  if (letters.length < MIN_CHARS) return { language: 'und', confidence: 0 };

  const viRatio = (text.match(VI_MARKS)?.length ?? 0) / letters.length;
  if (viRatio > 0.08) return { language: 'vi', confidence: Math.min(1, 0.6 + viRatio * 2) };

  const ranked = francAll(text, { minLength: MIN_CHARS });
  const [best, second] = ranked;
  if (!best || best[0] === 'und') return { language: 'und', confidence: 0 };
  const margin = best[1] - (second?.[1] ?? 0);
  return { language: ISO3_TO_1[best[0]] ?? best[0], confidence: Number(margin.toFixed(3)) };
}
