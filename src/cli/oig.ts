/**
 * Operator CLI.
 *   oig collect-once <sourceId>   Run collect + process synchronously (no queue), print result.
 *   oig packs                     List registered domain packs.
 *   oig seed-referral <tenantId> [--include-github]
 *                                 Register the Referral Pack sources and subscribe the tenant (idempotent).
 *   oig llm-ping [prompt]         One direct call to the configured LLM provider (no tenant, no cache).
 *   oig import-orgs <tenantId> <file.csv> [--source name] [--dry-run]
 *                                 Import organizations from CSV (idempotent per source + sourceRef/name+address).
 *   oig seed-orgs-osm <tenantId> --near lat,lng --radius-km N [--kind school,kindergarten] [--province X] [--district Y] [--dry-run]
 *                                 Fill the directory from OpenStreetMap (ODbL). Idempotent per OSM object.
 */
import { readFile } from 'node:fs/promises';
import { closeDb } from '../lib/db.js';
import { createMemoryRateLimiter } from '../core/governance/rate-limiter.js';
import { collectSource } from '../core/pipeline/collect.js';
import { processDocument } from '../core/pipeline/process.js';
import { createRuntime } from '../core/runtime.js';
import { listPacks } from '../packs/index.js';
import { REFERRAL_SOURCES } from '../packs/referral/sources.js';
import { withSystem, withTenant } from '../lib/db.js';
import { hostOf } from '../lib/url.js';
import { recordAudit } from '../core/store/audit.js';
import { providerFromEnv } from '../core/llm/registry.js';
import { config } from '../lib/config.js';
import { csvToOrganizations } from '../core/store/org-csv.js';
import { fetchOsmByKind, osmToOrganizations } from '../core/store/org-osm.js';
import { organizationInput, upsertOrganization } from '../core/store/organizations.js';

const [cmd, arg] = process.argv.slice(2);

try {
  if (cmd === 'collect-once' && arg) {
    const rt = createRuntime(createMemoryRateLimiter());
    const outcome = await collectSource(rt, arg);
    console.log(JSON.stringify(outcome, null, 2));
    if (outcome.status === 'collected') {
      for (const id of outcome.newDocumentIds) console.log(JSON.stringify(await processDocument(id, { llm: providerFromEnv(config()) })));
    }
  } else if (cmd === 'seed-referral' && arg) {
    const includeGithub = process.argv.includes('--include-github');
    const seeds = REFERRAL_SOURCES.filter((s) => !s.optional || (s.optional === 'github' && includeGithub));
    for (const s of seeds) {
      const id = await withSystem(async (tx) => {
        await tx.query(
          `INSERT INTO sources (kind, category, name, url, host, fetch_interval_minutes, respect_robots, config, terms_notes, terms_reviewed_at)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9, now()) ON CONFLICT (url) DO NOTHING`,
          [s.kind, s.category, s.name, s.url, hostOf(s.url), s.fetchIntervalMinutes, s.category !== 'authorized', s.config, s.termsNotes],
        );
        const { rows } = await tx.query('SELECT id FROM sources WHERE url = $1', [s.url]);
        return rows[0].id as string;
      });
      await withTenant(arg, async (tx) => {
        const t = await tx.query('SELECT 1 FROM tenants');
        if (!t.rowCount) throw new Error(`tenant ${arg} not found`);
        await tx.query(
          `INSERT INTO tenant_sources (tenant_id, source_id, pack_id) VALUES ($1,$2,'referral') ON CONFLICT DO NOTHING`,
          [arg, id],
        );
        await recordAudit(tx, { tenantId: arg, actor: 'cli', action: 'subscription.upsert', target: id, detail: { packId: 'referral', seed: s.name } });
      });
      console.log(`${s.category.padEnd(10)} ${s.name}  ${id}`);
    }
  } else if (cmd === 'llm-ping') {
    const provider = providerFromEnv(config());
    if (!provider) throw new Error('OIG_LLM_PROVIDER is none; set it (e.g. groq) and OIG_LLM_API_KEY');
    const t0 = Date.now();
    const r = await provider.complete({ task: 'cli.ping', prompt: arg ?? 'Reply with the single word: pong', maxOutputTokens: 512 });
    console.log(JSON.stringify({ provider: provider.id, model: provider.model, ms: Date.now() - t0, ...r }, null, 2));
  } else if (cmd === 'import-orgs' && arg) {
    const file = process.argv[4];
    if (!file) throw new Error('usage: oig import-orgs <tenantId> <file.csv> [--source name] [--dry-run]');
    const si = process.argv.indexOf('--source');
    const parsed = csvToOrganizations(await readFile(file, 'utf8'), { source: si > 0 ? process.argv[si + 1] ?? 'csv' : 'csv' });
    if (parsed.error) throw new Error(parsed.error);
    if (parsed.unknownColumns.length) console.log(`Bỏ qua cột không nhận ra: ${parsed.unknownColumns.join(', ')}`);
    const valid: ReturnType<typeof organizationInput.parse>[] = [];
    let rejected = 0;
    for (const { line, item } of parsed.rows) {
      const p = organizationInput.safeParse(item);
      if (p.success) valid.push(p.data);
      else { rejected++; console.log(`dòng ${line}: ${p.error.issues.map((i) => `${i.path.join('.') || 'item'}: ${i.message}`).join('; ')}`); }
    }
    let inserted = 0, updated = 0;
    if (!process.argv.includes('--dry-run') && valid.length) {
      await withTenant(arg, async (tx) => {
        if (!(await tx.query('SELECT 1 FROM tenants')).rowCount) throw new Error(`tenant ${arg} not found`);
        for (const o of valid) (await upsertOrganization(tx, arg, o)).inserted ? inserted++ : updated++;
        await recordAudit(tx, { tenantId: arg, actor: 'cli', action: 'organization.import', detail: { inserted, updated, rejected, file: file.split(/[\\/]/).pop() } });
      });
    }
    console.log(process.argv.includes('--dry-run')
      ? `Chạy thử: ${valid.length} dòng hợp lệ, ${rejected} dòng lỗi (chưa ghi gì).`
      : `Đã nhập: ${inserted} mới, ${updated} cập nhật, ${rejected} lỗi.`);
    if (rejected && !valid.length) process.exitCode = 1;
  } else if (cmd === 'seed-orgs-osm' && arg) {
    const opt = (n: string) => { const i = process.argv.indexOf(n); return i > 0 ? process.argv[i + 1] : undefined; };
    const near = opt('--near')?.split(',').map(Number);
    const radiusKm = Number(opt('--radius-km'));
    if (!near || near.length !== 2 || near.some(Number.isNaN) || !radiusKm) throw new Error('usage: oig seed-orgs-osm <tenantId> --near lat,lng --radius-km N [--kind school,kindergarten] [--province X] [--district Y] [--dry-run]');
    const found = await fetchOsmByKind({ lat: near[0]!, lng: near[1]!, radiusKm, kinds: opt('--kind')?.split(',').map((x) => x.trim()) }, { onProgress: (m) => console.log(`  ${m}`) });
    if (found.failedKinds.length) console.log(`Cảnh báo: chưa lấy được ${found.failedKinds.join(', ')} (Overpass bận) — chạy lại với --kind ${found.failedKinds.join(',')} để bổ sung.`);
    const { items, skipped } = osmToOrganizations({ elements: found.elements }, { province: opt('--province'), district: opt('--district') });
    const valid: ReturnType<typeof organizationInput.parse>[] = [];
    let rejected = 0;
    for (const it of items) {
      const p = organizationInput.safeParse(it);
      if (p.success) valid.push(p.data); else { rejected++; console.log(`bỏ qua ${it.sourceRef}: ${p.error.issues.map((i) => i.message).join('; ')}`); }
    }
    let inserted = 0, updated = 0;
    if (!process.argv.includes('--dry-run') && valid.length) {
      await withTenant(arg, async (tx) => {
        if (!(await tx.query('SELECT 1 FROM tenants')).rowCount) throw new Error(`tenant ${arg} not found`);
        for (const o of valid) (await upsertOrganization(tx, arg, o)).inserted ? inserted++ : updated++;
        await recordAudit(tx, { tenantId: arg, actor: 'cli', action: 'organization.import', detail: { inserted, updated, rejected, source: 'osm', near, radiusKm } });
      });
    }
    for (const o of valid.slice(0, 15)) console.log(`${o.kind.padEnd(13)} ${o.name}${o.subtype ? `  [${o.subtype}]` : ''}`);
    if (valid.length > 15) console.log(`… và ${valid.length - 15} nơi khác`);
    console.log(process.argv.includes('--dry-run')
      ? `Chạy thử: ${valid.length} tổ chức tìm thấy, ${skipped} bỏ qua (thiếu tên/tọa độ), ${rejected} lỗi. Chưa ghi gì.`
      : `Đã nhập từ OpenStreetMap: ${inserted} mới, ${updated} cập nhật, ${skipped} bỏ qua, ${rejected} lỗi.`);
  } else if (cmd === 'packs') {
    for (const p of listPacks()) console.log(`${p.id}@${p.version}  ${p.description}`);
  } else {
    console.log('usage: oig collect-once <sourceId> | oig packs | oig seed-referral <tenantId> [--include-github] | oig import-orgs <tenantId> <file.csv> [--source name] [--dry-run] | oig seed-orgs-osm <tenantId> --near lat,lng --radius-km N [...] | oig llm-ping [prompt]');
    process.exitCode = 1;
  }
} finally {
  await closeDb();
}
