import { db } from '../../lib/db.js';
import { sha256Hex } from '../../lib/hash.js';
import { logger } from '../../lib/logger.js';
import { getPack } from '../../packs/index.js';
import { redactPII } from '../llm/redact.js';
import type { LlmProvider, LlmRequest, LlmResult, PackLlm } from '../llm/types.js';
import type { EvalLabel, EvalPrediction, NormalizedDocument, SourceKind } from '../types.js';
import { score, scoreDuplicates } from './metrics.js';

/** Hard cap per AI run so a large set cannot run up an unexpected bill. */
export const EVAL_RUN_MAX_TOKENS = 600_000;

const approx = (s: string) => Math.ceil(s.length / 4);

/**
 * LLM access for evaluation runs. Not charged to any tenant's budget. Same PII
 * redaction as production. Responses are cached by prompt, so re-running an
 * unchanged prompt costs nothing and gives the same answer; changing the prompt
 * or the model misses the cache, which is what a before/after comparison needs.
 */
function evalLlm(provider: LlmProvider | null, usage: { tokens: number; calls: number; cached: number; skipped: number }): PackLlm {
  return {
    async complete(req: LlmRequest): Promise<LlmResult> {
      if (!provider) return { status: 'skipped', reason: 'no_provider' };
      const clean = { ...req, system: req.system === undefined ? undefined : redactPII(req.system), prompt: redactPII(req.prompt) };
      const key = sha256Hex(JSON.stringify([provider.id, provider.model, clean.task, clean.system ?? '', clean.prompt, clean.maxOutputTokens ?? null, !!clean.json]));
      const hit = await db().query('SELECT response, input_tokens, output_tokens FROM eval_llm_cache WHERE cache_key = $1', [key]);
      if (hit.rows[0]) {
        usage.cached++;
        const r = hit.rows[0];
        return { status: 'ok', text: r.response.text, json: r.response.json, cached: true, inputTokens: r.input_tokens, outputTokens: r.output_tokens };
      }
      if (usage.tokens + approx((clean.system ?? '') + clean.prompt) + (clean.maxOutputTokens ?? 1024) > EVAL_RUN_MAX_TOKENS) {
        usage.skipped++;
        return { status: 'skipped', reason: 'budget_exhausted' };
      }
      let res;
      try {
        res = await provider.complete(clean);
      } catch (e) {
        return { status: 'error', error: (e as Error).message };
      }
      usage.calls++;
      usage.tokens += res.inputTokens + res.outputTokens;
      let json: unknown;
      if (clean.json) { try { json = JSON.parse(res.text); } catch { json = undefined; } }
      await db().query(
        `INSERT INTO eval_llm_cache (cache_key, provider, model, response, input_tokens, output_tokens)
         VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT (cache_key) DO NOTHING`,
        [key, provider.id, provider.model, { text: res.text, json }, res.inputTokens, res.outputTokens],
      );
      return { status: 'ok', text: res.text, json, cached: false, inputTokens: res.inputTokens, outputTokens: res.outputTokens };
    },
  };
}

const rulesOnly: PackLlm = { complete: async () => ({ status: 'skipped', reason: 'llm_disabled' }) };

export async function executeRun(runId: string, provider: LlmProvider | null): Promise<void> {
  const usage = { tokens: 0, calls: 0, cached: 0, skipped: 0 };
  try {
    const { rows: [run] } = await db().query(
      `SELECT r.id, r.mode, s.id AS set_id, s.pack_id, s.config FROM eval_runs r JOIN eval_sets s ON s.id = r.set_id WHERE r.id = $1`, [runId]);
    if (!run) return;
    const pack = getPack(run.pack_id, { includeDraft: true });
    if (!pack?.evaluation) throw new Error(`pack '${run.pack_id}' has no evaluation support`);
    if (run.mode === 'llm' && !provider) throw new Error('Chưa cấu hình nhà cung cấp AI (OIG_LLM_PROVIDER)');
    const llm = run.mode === 'llm' ? evalLlm(provider, usage) : rulesOnly;
    const { rows: items } = await db().query(
      `SELECT id, source_name, source_kind, url, title, body_text, previous_body, published_at, created_at, label
         FROM eval_items WHERE set_id = $1 ORDER BY created_at, id`, [run.set_id]);

    const predictions: Record<string, EvalPrediction> = {};
    let errors = 0;
    for (const it of items) {
      const doc: NormalizedDocument = {
        id: it.id, sourceId: 'eval', canonicalUrl: it.url, title: it.title, bodyText: it.body_text, author: null,
        publishedAt: it.published_at, language: null, nearDuplicateOf: null,
        previous: it.previous_body == null ? null : { title: it.title, bodyText: it.previous_body, firstSeenAt: it.created_at },
        firstSeenAt: it.published_at ?? it.created_at, metadata: {},
      };
      try {
        const drafts = await pack.classify(doc, {
          tenantId: 'eval', llm, config: run.config ?? {},
          source: { id: 'eval', name: it.source_name ?? 'Thủ công', url: it.url ?? 'https://manual.invalid/', category: 'web', kind: (it.source_kind ?? 'rss') as SourceKind },
        });
        predictions[it.id] = pack.evaluation.predict(drafts);
      } catch (e) {
        errors++;
        predictions[it.id] = { relevant: false, entity: null, topics: [], sentiment: null, method: 'error' };
        logger.warn({ err: (e as Error).message, item: it.id }, 'eval item failed');
      }
    }

    const labelled = items.filter((i) => i.label);
    const metrics = {
      ...score(labelled.map((i) => ({ id: i.id, label: i.label as EvalLabel, prediction: predictions[i.id]! }))),
      duplicates: scoreDuplicates(labelled.map((i) => ({
        id: i.id, text: `${i.title ?? ''} ${i.body_text}`, event: (i.label as EvalLabel).event, unsure: (i.label as EvalLabel).unsure,
      }))),
      errors,
      llm: run.mode === 'llm' ? usage : undefined,
    };
    await db().query(
      `UPDATE eval_runs SET status = 'done', items = $2, metrics = $3, predictions = $4, tokens = $5, finished_at = now() WHERE id = $1`,
      [runId, items.length, metrics, predictions, usage.tokens],
    );
  } catch (e) {
    await db().query(`UPDATE eval_runs SET status = 'error', error = $2, tokens = $3, finished_at = now() WHERE id = $1`,
      [runId, (e as Error).message.slice(0, 500), usage.tokens]);
  }
}
