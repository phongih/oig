import type { EvalLabel, EvalPrediction } from '../types.js';
import { hamming, NEAR_DUPLICATE_MAX_DISTANCE, simhash } from '../intelligence/simhash.js';

/**
 * Scores a pack's predictions against human labels. Pure functions: the same
 * inputs always give the same numbers, so before/after runs are comparable.
 *
 * Relevance is scored on every labelled item. Entity, topics and sentiment are
 * scored only where both the label and the prediction say "relevant" (otherwise
 * the relevance score already counts the miss).
 */

export interface ScoredItem {
  id: string;
  label: EvalLabel;
  prediction: EvalPrediction;
}

export interface PRF { precision: number | null; recall: number | null; f1: number | null; tp: number; fp: number; fn: number }

export interface Metrics {
  labelled: number;
  relevance: PRF & { accuracy: number | null };
  /** Share of correctly attributed items among items both sides call relevant. */
  entity: { accuracy: number | null; n: number; confusions: { label: string; predicted: string; count: number }[] };
  topics: { micro: PRF; perTopic: Record<string, PRF> };
  sentiment: { accuracy: number | null; n: number };
  duplicates?: PRF & { events: number };
}

const ratio = (a: number, b: number) => (b === 0 ? null : a / b);

export function prf(tp: number, fp: number, fn: number): PRF {
  const precision = ratio(tp, tp + fp);
  const recall = ratio(tp, tp + fn);
  // No positives on either side: undefined. Positives but no hits: 0.
  const f1 = tp === 0 ? (fp + fn > 0 ? 0 : null) : (2 * precision! * recall!) / (precision! + recall!);
  return { precision, recall, f1, tp, fp, fn };
}

export function score(items: ScoredItem[]): Metrics {
  const usable = items.filter((i) => !i.label.unsure);
  let tp = 0, fp = 0, fn = 0, tn = 0;
  for (const i of usable) {
    if (i.label.relevant && i.prediction.relevant) tp++;
    else if (!i.label.relevant && i.prediction.relevant) fp++;
    else if (i.label.relevant && !i.prediction.relevant) fn++;
    else tn++;
  }

  const both = usable.filter((i) => i.label.relevant && i.prediction.relevant);

  let entityOk = 0;
  const conf = new Map<string, number>();
  for (const i of both) {
    if ((i.label.entity ?? null) === (i.prediction.entity ?? null)) entityOk++;
    else {
      const k = `${i.label.entity ?? '—'}\u0000${i.prediction.entity ?? '—'}`;
      conf.set(k, (conf.get(k) ?? 0) + 1);
    }
  }

  const per = new Map<string, { tp: number; fp: number; fn: number }>();
  const bump = (t: string, k: 'tp' | 'fp' | 'fn') => {
    const c = per.get(t) ?? { tp: 0, fp: 0, fn: 0 };
    c[k]++;
    per.set(t, c);
  };
  for (const i of both) {
    const l = new Set(i.label.topics ?? []);
    const p = new Set(i.prediction.topics ?? []);
    for (const t of p) bump(t, l.has(t) ? 'tp' : 'fp');
    for (const t of l) if (!p.has(t)) bump(t, 'fn');
  }
  let mt = 0, mf = 0, mn = 0;
  const perTopic: Record<string, PRF> = {};
  for (const [t, c] of [...per.entries()].sort()) {
    perTopic[t] = prf(c.tp, c.fp, c.fn);
    mt += c.tp; mf += c.fp; mn += c.fn;
  }

  const sent = both.filter((i) => i.label.sentiment);
  const sentOk = sent.filter((i) => i.label.sentiment === i.prediction.sentiment).length;

  return {
    labelled: usable.length,
    relevance: { ...prf(tp, fp, fn), accuracy: ratio(tp + tn, usable.length) },
    entity: {
      accuracy: ratio(entityOk, both.length),
      n: both.length,
      confusions: [...conf.entries()]
        .map(([k, count]) => { const [label, predicted] = k.split('\u0000'); return { label: label!, predicted: predicted!, count }; })
        .sort((a, b) => b.count - a.count).slice(0, 10),
    },
    topics: { micro: prf(mt, mf, mn), perTopic },
    sentiment: { accuracy: ratio(sentOk, sent.length), n: sent.length },
  };
}

/**
 * Duplicate detection scored pairwise: a pair is "true" when both items carry
 * the same event tag, "predicted" when their simhash distance is within the
 * production threshold. Items without an event tag count as unique stories.
 */
export function scoreDuplicates(items: { id: string; text: string; event?: string | null; unsure?: boolean }[], maxDistance = NEAR_DUPLICATE_MAX_DISTANCE): PRF & { events: number } {
  const usable = items.filter((i) => !i.unsure).map((i) => ({ ...i, h: simhash(i.text) }));
  let tp = 0, fp = 0, fn = 0;
  for (let a = 0; a < usable.length; a++) {
    for (let b = a + 1; b < usable.length; b++) {
      const x = usable[a]!, y = usable[b]!;
      const same = !!x.event && x.event === y.event;
      const pred = x.h !== null && y.h !== null && hamming(x.h, y.h) <= maxDistance;
      if (same && pred) tp++;
      else if (!same && pred) fp++;
      else if (same && !pred) fn++;
    }
  }
  const counts = new Map<string, number>();
  for (const i of usable) if (i.event) counts.set(i.event, (counts.get(i.event) ?? 0) + 1);
  return { ...prf(tp, fp, fn), events: [...counts.values()].filter((n) => n > 1).length };
}

/** Per-item verdict used to list what got better or worse between two runs. */
export function itemVerdict(label: EvalLabel, p: EvalPrediction): { relevance: boolean; entity: boolean | null; topics: number | null } {
  const relevance = label.relevant === p.relevant;
  if (!(label.relevant && p.relevant)) return { relevance, entity: null, topics: null };
  const l = new Set(label.topics ?? []);
  const q = new Set(p.topics ?? []);
  const inter = [...l].filter((t) => q.has(t)).length;
  const union = new Set([...l, ...q]).size;
  return { relevance, entity: (label.entity ?? null) === (p.entity ?? null), topics: union === 0 ? 1 : inter / union };
}
