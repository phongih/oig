import { sha256Hex } from '../../lib/hash.js';
import { withTenant } from '../../lib/db.js';
import { redactPII } from './redact.js';
import type { LlmProvider, LlmRequest, LlmResult, PackLlm } from './types.js';

const approxTokens = (s: string) => Math.ceil(s.length / 4);

/**
 * Tenant-bound LLM access for one (pack, document):
 *  1. redact PII  2. cache lookup (tenant-scoped)  3. monthly budget check
 *  4. provider call  5. record call (cache + usage ledger) under RLS.
 * The budget check is pre-call and conservative (estimated input + max output);
 * concurrent calls can overshoot slightly, bounded by worker concurrency.
 */
export function createPackLlm(opts: {
  provider: LlmProvider | null;
  tenantId: string;
  packId: string;
  documentId: string;
  nearDuplicate: boolean;
}): PackLlm {
  return {
    async complete(req: LlmRequest): Promise<LlmResult> {
      if (!opts.provider) return { status: 'skipped', reason: 'no_provider' };
      if (opts.nearDuplicate) return { status: 'skipped', reason: 'near_duplicate' };
      const provider = opts.provider;

      const clean: LlmRequest = {
        ...req,
        system: req.system === undefined ? undefined : redactPII(req.system),
        prompt: redactPII(req.prompt),
      };
      const cacheKey = sha256Hex(JSON.stringify([
        provider.id, provider.model, clean.task, clean.system ?? '', clean.prompt, clean.maxOutputTokens ?? null, !!clean.json,
      ]));

      const pre = await withTenant(opts.tenantId, async (tx) => {
        const hit = await tx.query('SELECT response, input_tokens, output_tokens FROM llm_calls WHERE cache_key = $1', [cacheKey]);
        if (hit.rows[0]) return { kind: 'hit' as const, row: hit.rows[0] };
        const t = await tx.query(
          `SELECT t.llm_monthly_token_budget AS budget,
                  COALESCE((SELECT sum(input_tokens + output_tokens) FROM llm_calls
                             WHERE created_at >= date_trunc('month', now())), 0)::int AS used
             FROM tenants t`,
        );
        return { kind: 'miss' as const, budget: t.rows[0]?.budget ?? 0, used: t.rows[0]?.used ?? 0 };
      });

      if (pre.kind === 'hit') {
        const r = pre.row.response;
        return { status: 'ok', text: r.text, json: r.json, cached: true, inputTokens: pre.row.input_tokens, outputTokens: pre.row.output_tokens };
      }
      if (pre.budget <= 0) return { status: 'skipped', reason: 'llm_disabled' };
      const estimate = approxTokens((clean.system ?? '') + clean.prompt) + (clean.maxOutputTokens ?? 1024);
      if (pre.used + estimate > pre.budget) return { status: 'skipped', reason: 'budget_exhausted' };

      let res;
      try {
        res = await provider.complete(clean);
      } catch (err) {
        return { status: 'error', error: (err as Error).message };
      }
      let json: unknown;
      if (clean.json) {
        try {
          json = JSON.parse(res.text);
        } catch {
          json = undefined;
        }
      }
      await withTenant(opts.tenantId, (tx) =>
        tx.query(
          `INSERT INTO llm_calls (tenant_id, cache_key, provider, model, task, pack_id, document_id, response, input_tokens, output_tokens)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) ON CONFLICT (tenant_id, cache_key) DO NOTHING`,
          [opts.tenantId, cacheKey, provider.id, provider.model, clean.task, opts.packId, opts.documentId,
           { text: res.text, json }, res.inputTokens, res.outputTokens],
        ),
      );
      return { status: 'ok', text: res.text, json, cached: false, inputTokens: res.inputTokens, outputTokens: res.outputTokens };
    },
  };
}
