import { useEffect, useMemo, useState } from 'react';
import { api, type Session } from '../api';
import { hostOf, rememberPackNames } from '../format';
import { useApi } from '../hooks';
import { PackConfigFields, clean } from '../packConfig';
import { Loading, Notice, PageHead } from '../ui';
import { OneTimeKey } from './Admin';

// ── Types ───────────────────────────────────────────────────

interface PackRow { id: string; name: string; version: string; description: string; kind: string; status: 'draft' | 'active' | 'disabled'; tenants: number }
interface SuggestSource { id: string; name: string; url: string; kind: string; sector: string | null; enabled: boolean; healthy: boolean; lastReason: string | null; perDay: number; measured: boolean; suggested?: boolean }
interface SuggestPack {
  id: string; name: string; sector: string | null; usesLlm: boolean; evaluated: boolean; defaultEntities: number; listFields: string[];
  configFields: { name: string; label: string; type: 'lines' | 'text' | 'number'; help?: string }[];
  sources: SuggestSource[];
}
interface Suggest { packs: SuggestPack[]; allSources: SuggestSource[]; tenants: { id: string; slug: string; name: string }[] }
interface PackEstimate { packId: string; name: string; itemsPerDay: number; low: number; high: number; measured: { items: number; aiItems: number; share: number | null; used: boolean } }
interface Estimate { itemsPerDay: number; low: number; high: number; recommended: number; perPack: PackEstimate[]; assumptions: { tokensPerCall: number; shareLow: number; shareHigh: number } }
interface ImportRow { index: number; status: 'new' | 'exists' | 'duplicate' | 'invalid'; error?: string; draft: { name?: string; url?: string; kind?: string } }
interface Created { id: string; slug: string; name: string; apiKey: string; summary: { packs: string[]; subscriptions: number; sourcesCreated: number; llmMonthlyTokens: number } }

const STEPS = ['Thông tin', 'Domain Pack', 'Đối tượng theo dõi', 'Nguồn', 'Ngân sách AI', 'Xác nhận'];
const fmt = (n: number) => n.toLocaleString('vi-VN');
const toSlug = (s: string) => s.normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/đ/gi, 'd').toLowerCase()
  .replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 63);

// ── Wizard ──────────────────────────────────────────────────

export function TenantWizard({ session }: { session: Session }) {
  const { data: packList } = useApi<{ data: PackRow[] }>(session, '/v1/admin/packs');
  const { data: tenantList } = useApi<{ data: { slug: string }[] }>(session, '/v1/admin/tenants');
  const [step, setStep] = useState(0);
  const [name, setName] = useState('');
  const [slug, setSlug] = useState('');
  const [slugTouched, setSlugTouched] = useState(false);
  const [chosen, setChosen] = useState<string[]>([]);
  const [suggest, setSuggest] = useState<Suggest | null>(null);
  const [configs, setConfigs] = useState<Record<string, Record<string, unknown>>>({});
  const [picks, setPicks] = useState<Record<string, Set<string>>>({});
  const [showAll, setShowAll] = useState<Record<string, boolean>>({});
  const [csv, setCsv] = useState({ text: '', packId: '', sector: '' });
  const [csvRows, setCsvRows] = useState<ImportRow[] | null>(null);
  const [estimate, setEstimate] = useState<Estimate | null>(null);
  const [budgetMode, setBudgetMode] = useState<'recommended' | 'custom' | 'off'>('recommended');
  const [customBudget, setCustomBudget] = useState('');
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [created, setCreated] = useState<Created | null>(null);
  const [keySaved, setKeySaved] = useState(false);

  useEffect(() => { if (!slugTouched) setSlug(toSlug(name)); }, [name, slugTouched]);
  useEffect(() => { rememberPackNames(packList?.data); }, [packList]);

  const slugTaken = !!tenantList?.data.some((t) => t.slug === slug);
  const slugValid = /^[a-z0-9][a-z0-9-]{1,62}$/.test(slug);
  const packs = suggest?.packs.filter((p) => chosen.includes(p.id)) ?? [];
  const aiPacks = packs.filter((p) => p.usesLlm);

  // Load suggestions whenever the chosen packs change; keep the admin's edits for packs still chosen.
  useEffect(() => {
    if (!chosen.length) { setSuggest(null); return; }
    let live = true;
    api<Suggest>(session, `/v1/admin/onboarding/suggest?packs=${chosen.join(',')}`).then((s) => {
      if (!live) return;
      setSuggest(s);
      setPicks((cur) => {
        const next: Record<string, Set<string>> = {};
        for (const p of s.packs) next[p.id] = cur[p.id] ?? new Set(p.sources.filter((x) => x.suggested).map((x) => x.id));
        return next;
      });
      setCsv((c) => ({ ...c, packId: chosen.includes(c.packId) ? c.packId : chosen[0]!, sector: c.sector || s.packs[0]?.sector || '' }));
    }).catch((e) => setErr((e as Error).message));
    return () => { live = false; };
  }, [chosen.join(','), session]);

  const selectedIds = useMemo(() => [...new Set(Object.entries(picks).filter(([id]) => chosen.includes(id)).flatMap(([, s]) => [...s]))], [picks, chosen]);
  const newKinds = (csvRows ?? []).filter((r) => r.status === 'new').map((r) => r.draft.kind ?? 'rss');

  // Budget estimate follows the source selection and the watch lists (debounced: it runs the packs on recent items).
  useEffect(() => {
    if (step < 4 || !aiPacks.length) return;
    const t = setTimeout(() => {
      api<Estimate>(session, '/v1/admin/onboarding/estimate', { method: 'POST', body: {
        packs: aiPacks.map((p) => ({ packId: p.id, config: clean(configs[p.id] ?? {}), sourceIds: [...(picks[p.id] ?? [])] })),
        newSources: csv.packId && newKinds.length ? { packId: csv.packId, kinds: newKinds } : undefined,
      } }).then(setEstimate).catch(() => setEstimate(null));
    }, 250);
    return () => clearTimeout(t);
  }, [step, selectedIds.join(','), newKinds.join(','), aiPacks.map((p) => p.id).join(','), JSON.stringify(configs)]);

  const budget = !aiPacks.length || budgetMode === 'off' ? 0
    : budgetMode === 'custom' ? Number(customBudget.replace(/\D/g, '')) || 0
    : estimate?.recommended ?? 0;

  async function previewCsv() {
    setErr(null);
    try {
      const r = await api<{ rows: ImportRow[] }>(session, '/v1/admin/sources/import', { method: 'POST', body: { text: csv.text, defaultSector: csv.sector || undefined } });
      setCsvRows(r.rows);
    } catch (e) { setErr((e as Error).message); setCsvRows(null); }
  }

  async function submit() {
    setErr(null); setBusy(true);
    try {
      const r = await api<Created>(session, '/v1/admin/onboarding', { method: 'POST', body: {
        name: name.trim(), slug,
        packs: chosen.map((id) => ({ packId: id, config: clean(configs[id] ?? {}), sourceIds: [...(picks[id] ?? [])] })),
        newSources: csv.text.trim() && csvRows?.some((x) => x.status === 'new' || x.status === 'exists')
          ? { text: csv.text, packId: csv.packId, defaultSector: csv.sector || undefined, rows: csvRows.filter((x) => x.status === 'new' || x.status === 'exists').map((x) => x.index) }
          : undefined,
        llmMonthlyTokens: budget,
      } });
      setCreated(r);
    } catch (e) { setErr((e as Error).message); }
    setBusy(false);
  }

  // Problems that block moving on, per step.
  const blockers: Record<number, string | null> = {
    0: !name.trim() ? 'Nhập tên tenant' : !slugValid ? 'Mã chỉ gồm chữ thường, số, gạch ngang (2–63 ký tự)' : slugTaken ? `Mã “${slug}” đã có tenant dùng` : null,
    1: !chosen.length ? 'Chọn ít nhất một Pack' : !suggest ? 'Đang tải…' : null,
    2: null, 3: csv.text.trim() && !csvRows ? 'Bấm Kiểm tra cho danh sách nguồn mới, hoặc xoá ô đó' : null, 4: null, 5: null,
  };

  // Non-blocking advice collected for the review step.
  const warnings: string[] = [];
  for (const p of packs) {
    const hasList = p.listFields.some((f) => clean(configs[p.id] ?? {})[f]);
    if (p.listFields.length && !hasList && p.defaultEntities === 0) warnings.push(`${p.name}: chưa có đối tượng theo dõi, tin chỉ được xếp vào thị trường chung.`);
    const n = (picks[p.id]?.size ?? 0) + (csv.packId === p.id ? newKinds.length : 0);
    if (!n) warnings.push(`${p.name}: chưa gắn nguồn nào, sẽ chưa có signal.`);
    if (!p.evaluated) warnings.push(`${p.name}: chưa có lần chạy bộ đánh giá nào; nên đo chất lượng trước khi giao cho khách.`);
  }
  if (aiPacks.length && budget === 0) warnings.push('AI tắt: chỉ dùng quy tắc từ khoá, tóm tắt và phân loại kém hơn.');
  if (budget > 0 && estimate && budget < estimate.low) warnings.push(`Ngân sách ${fmt(budget)} token thấp hơn mức ước tính tối thiểu (${fmt(estimate.low)}); AI sẽ hết giữa tháng.`);

  if (!packList) return <Loading />;

  if (created) {
    return (
      <>
        <p className="crumb"><a href="#/admin/tenants">Tenant</a></p>
        <PageHead title={`Đã mở tenant ${created.name}`} />
        {!keySaved ? <OneTimeKey value={created.apiKey} onDone={() => setKeySaved(true)} /> : <Notice>Key đã được lưu. Nếu làm mất, thu hồi và cấp key mới ở trang tenant.</Notice>}
        <dl className="facts wizard-summary">
          <dt>Mã</dt><dd>{created.slug}</dd>
          <dt>Domain Pack</dt><dd>{packs.map((p) => p.name).join(', ')}</dd>
          <dt>Nguồn đã gắn</dt><dd>{created.summary.subscriptions}{created.summary.sourcesCreated ? ` (trong đó ${created.summary.sourcesCreated} nguồn mới)` : ''}</dd>
          <dt>Ngân sách AI</dt><dd>{created.summary.llmMonthlyTokens ? `${fmt(created.summary.llmMonthlyTokens)} token/tháng` : 'Tắt'}</dd>
        </dl>
        <h2>Kết nối hệ thống của tenant</h2>
        <p>Hệ thống của tenant (EduOS, OGC…) đọc signal bằng key vừa cấp. Lần đọc đầu tiên sẽ đánh dấu mục “đã kết nối” trên trang tenant.</p>
        <pre className="code-block">{`curl https://oig.eduos.vn/v1/signals?status=unverified \\
  -H "authorization: Bearer <API key>"`}</pre>
        <div className="actions">
          <a className="btn btn-primary" href={`#/admin/tenants/${created.id}`}>Xem mức sẵn sàng của tenant</a>
          <a className="btn" href="#/admin/tenants">Về danh sách tenant</a>
        </div>
      </>
    );
  }

  return (
    <>
      <p className="crumb"><a href="#/admin/tenants">Tenant</a></p>
      <PageHead title="Mở tenant mới" />
      <ol className="stepper" aria-label="Các bước">
        {STEPS.map((s, i) => (
          <li key={s} className={i === step ? 'on' : i < step ? 'done' : ''} aria-current={i === step ? 'step' : undefined}>
            <button type="button" disabled={i > step} onClick={() => setStep(i)}>{s}</button>
          </li>
        ))}
      </ol>
      {err && <Notice kind="error">{err}</Notice>}

      <section className="wizard-step" aria-label={STEPS[step]}>
        {step === 0 && (
          <div className="wizard-form">
            <label className="field"><span>Tên tenant</span><input autoFocus value={name} onChange={(e) => setName(e.target.value)} placeholder="Ví dụ: Trường Quốc tế ABC" /></label>
            <label className="field"><span>Mã (slug)</span>
              <input value={slug} onChange={(e) => { setSlugTouched(true); setSlug(e.target.value.toLowerCase()); }} aria-invalid={!!blockers[0] && !!name} />
              <small className={slugTaken || (!slugValid && slug) ? 'bad' : 'muted'}>{slugTaken ? `“${slug}” đã có tenant dùng` : 'Tự tạo từ tên; dùng trong log và audit, không đổi được sau này.'}</small></label>
          </div>
        )}

        {step === 1 && (
          <>
            <p className="muted">Chọn các lĩnh vực tenant cần theo dõi. Pack đang ở bản nháp phải được bật (sau khi đánh giá) mới dùng được.</p>
            <div className="pack-choices">
              {packList.data.map((p) => {
                const usable = p.status === 'active';
                const on = chosen.includes(p.id);
                return (
                  <label key={p.id} className={`pack-choice ${on ? 'on' : ''} ${usable ? '' : 'off'}`}>
                    <input type="checkbox" disabled={!usable} checked={on}
                      onChange={() => setChosen(on ? chosen.filter((x) => x !== p.id) : [...chosen, p.id])} />
                    <span className="pack-choice-name">{p.name}</span>
                    <span className="pack-choice-desc">{p.description}</span>
                    <span className="pack-choice-meta">{usable ? (p.tenants ? `${p.tenants} tenant đang dùng` : 'Chưa tenant nào dùng') : p.status === 'draft' ? 'Bản nháp, chưa bật' : 'Đã tắt'}</span>
                  </label>
                );
              })}
            </div>
          </>
        )}

        {step === 2 && (
          <>
            {packs.every((p) => !p.configFields.length) && <Notice>Các Pack đã chọn không cần cấu hình. Bấm Tiếp.</Notice>}
            {packs.filter((p) => p.configFields.length).map((p) => (
              <div key={p.id} className="pack-settings">
                <h3>{p.name}</h3>
                {p.defaultEntities > 0 && <p className="muted small">Pack đã có sẵn {p.defaultEntities} đối tượng; phần dưới chỉ để thêm đối tượng riêng của tenant.</p>}
                {suggest && suggest.tenants.length > 0 && (
                  <label className="field copy-from"><span>Chép từ tenant khác</span>
                    <select value="" onChange={async (e) => {
                      if (!e.target.value) return;
                      const d = await api<{ packs: { pack_id: string; config: Record<string, unknown> }[] }>(session, `/v1/admin/tenants/${e.target.value}`);
                      const c = d.packs.find((x) => x.pack_id === p.id)?.config;
                      if (c) setConfigs({ ...configs, [p.id]: c }); else setErr('Tenant đó chưa có cấu hình chung cho Pack này.');
                    }}>
                      <option value="">Chọn tenant…</option>
                      {suggest.tenants.map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}
                    </select></label>
                )}
                <PackConfigFields fields={p.configFields} value={configs[p.id] ?? {}} onChange={(v) => setConfigs({ ...configs, [p.id]: v })} />
              </div>
            ))}
          </>
        )}

        {step === 3 && suggest && (
          <>
            {packs.map((p) => {
              const set = picks[p.id] ?? new Set<string>();
              const list = showAll[p.id] ? suggest.allSources : p.sources;
              const toggle = (id: string) => { const n = new Set(set); n.has(id) ? n.delete(id) : n.add(id); setPicks({ ...picks, [p.id]: n }); };
              return (
                <div key={p.id} className="pack-settings">
                  <h3>{p.name} <span className="muted small">{set.size} nguồn được chọn</span></h3>
                  <p className="muted small">{p.sector ? `Gợi ý: nguồn thuộc ngành “${p.sector}”. Nguồn đang lỗi hay tạm dừng không được chọn sẵn.` : 'Pack không gắn với ngành nào; chọn trong danh sách mọi nguồn.'}</p>
                  {list.length ? (
                    <ul className="picklist">
                      {list.map((s) => (
                        <li key={s.id}><label>
                          <input type="checkbox" checked={set.has(s.id)} onChange={() => toggle(s.id)} />
                          <span><span className="row-title">{s.name}</span>
                            <span className="row-sub">{s.kind}, {hostOf(s.url)}{s.sector ? `, ${s.sector}` : ''}, {s.measured ? `khoảng ${s.perDay < 1 ? s.perDay.toFixed(1) : Math.round(s.perDay)} tin/ngày` : 'chưa có số liệu'}
                              {!s.healthy && <span className="bad">. {s.enabled ? `Đang lỗi${s.lastReason ? `: ${s.lastReason}` : ''}` : 'Đang tạm dừng'}</span>}</span></span>
                        </label></li>
                      ))}
                    </ul>
                  ) : <p className="muted">Chưa có nguồn nào thuộc ngành này. Thêm ở ô bên dưới.</p>}
                  <button type="button" className="btn btn-small btn-quiet" onClick={() => setShowAll({ ...showAll, [p.id]: !showAll[p.id] })}>
                    {showAll[p.id] ? 'Chỉ hiện nguồn gợi ý' : `Hiện mọi nguồn (${suggest.allSources.length})`}</button>
                </div>
              );
            })}
            <div className="pack-settings">
              <h3>Thêm nguồn mới</h3>
              <p className="muted small">Dán CSV (cột bắt buộc: url; tuỳ chọn: tên, ngành, loại, chu kỳ) hoặc JSON <code>oig.sources/v1</code>. Nguồn được tạo cùng lúc với tenant.</p>
              <textarea className="mono" rows={4} spellCheck={false} value={csv.text} onChange={(e) => { setCsv({ ...csv, text: e.target.value }); setCsvRows(null); }}
                placeholder={'tên,url\nTrang học phí ABC,https://abc.edu.vn/hoc-phi'} aria-label="Danh sách nguồn mới" />
              <div className="row-controls">
                <label className="field"><span>Gắn với Pack</span>
                  <select value={csv.packId} onChange={(e) => setCsv({ ...csv, packId: e.target.value })}>{packs.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}</select></label>
                <label className="field"><span>Ngành mặc định</span><input value={csv.sector} maxLength={60} onChange={(e) => { setCsv({ ...csv, sector: e.target.value }); setCsvRows(null); }} /></label>
                <button type="button" className="btn" disabled={!csv.text.trim()} onClick={previewCsv}>Kiểm tra</button>
              </div>
              {csvRows && (
                <ul className="plain-list">
                  {csvRows.map((r) => (
                    <li key={r.index}><span className={`health health-${r.status === 'new' ? 'ok' : r.status === 'exists' ? 'idle' : 'bad'}`}>
                      {r.status === 'new' ? 'Sẽ thêm' : r.status === 'exists' ? 'Đã có, sẽ gắn' : r.status === 'duplicate' ? 'Trùng' : 'Lỗi'}</span> {r.draft.name ?? r.draft.url}
                      {r.error && <span className="row-sub">{r.error}</span>}</li>
                  ))}
                </ul>
              )}
            </div>
          </>
        )}

        {step === 4 && (
          aiPacks.length ? (
            <div className="budget">
              {estimate ? (
                <>
                  <p className="budget-estimate">
                    Khoảng <strong>{fmt(estimate.itemsPerDay)}</strong> tin/ngày từ các nguồn đã chọn → ước tính <strong>{fmt(estimate.low)}–{fmt(estimate.high)}</strong> token/tháng.
                  </p>
                  <ul className="estimate-basis">
                    {estimate.perPack.map((e) => {
                      const p = packs.find((x) => x.id === e.packId);
                      const noList = !!p && p.listFields.length > 0 && p.defaultEntities === 0 && !p.listFields.some((f) => clean(configs[p.id] ?? {})[f]);
                      return (
                        <li key={e.packId}><strong>{e.name}</strong>: {fmt(e.itemsPerDay)} tin/ngày;{' '}
                          {e.measured.used
                            ? <>chạy thử Pack trên {e.measured.items} tin gần đây, {e.measured.aiItems} tin ({Math.round((e.measured.share ?? 0) * 100)}%) cần AI.</>
                            : <>chưa đủ tin gần đây để đo ({e.measured.items} tin), tạm giả định {Math.round(estimate.assumptions.shareLow * 100)}–{Math.round(estimate.assumptions.shareHigh * 100)}% cần AI.</>}
                          {noList && e.measured.used && e.measured.aiItems === 0 && <span className="muted"> Chưa có đối tượng theo dõi nên gần như không tin nào tới AI; thêm ở bước 3.</span>}
                        </li>
                      );
                    })}
                  </ul>
                  <p className="muted small">Mỗi lần AI phân tích khoảng {fmt(estimate.assumptions.tokensPerCall)} token. Nguồn chưa có số liệu được tính theo mức trung bình của loại nguồn. Lần chạy thử chỉ dùng quy tắc, không tốn token.</p>
                </>
              ) : <Loading />}
              <fieldset className="budget-options">
                <legend>Ngân sách AI mỗi tháng</legend>
                <label className="check-line"><input type="radio" name="b" checked={budgetMode === 'recommended'} onChange={() => setBudgetMode('recommended')} />
                  Đề xuất: <strong>{estimate ? `${fmt(estimate.recommended)} token` : '…'}</strong> <span className="muted">(cao hơn ước tính khoảng 20%)</span></label>
                <label className="check-line"><input type="radio" name="b" checked={budgetMode === 'custom'} onChange={() => setBudgetMode('custom')} />
                  Tự đặt: <input className="inline-num" inputMode="numeric" value={customBudget} onFocus={() => setBudgetMode('custom')} onChange={(e) => setCustomBudget(e.target.value)} placeholder="ví dụ 500000" /> token</label>
                <label className="check-line"><input type="radio" name="b" checked={budgetMode === 'off'} onChange={() => setBudgetMode('off')} />
                  Tắt AI, chỉ dùng quy tắc từ khoá</label>
              </fieldset>
              <p className="muted small">Đổi được bất cứ lúc nào ở trang tenant. Tin trùng lặp không tốn token; khi hết ngân sách, OIG tự chuyển sang quy tắc.</p>
            </div>
          ) : <Notice>Các Pack đã chọn không dùng AI. Bấm Tiếp.</Notice>
        )}

        {step === 5 && (
          <>
            <dl className="facts wizard-summary">
              <dt>Tenant</dt><dd>{name} <span className="muted">({slug})</span></dd>
              {packs.map((p) => {
                const cfg = clean(configs[p.id] ?? {});
                const n = p.listFields.reduce((a, f) => a + (Array.isArray(cfg[f]) ? (cfg[f] as unknown[]).length : 0), 0);
                const fromCsv = csv.packId === p.id && csvRows ? csvRows.filter((r) => r.status === 'new' || r.status === 'exists').length : 0;
                return [
                  <dt key={`${p.id}-t`}>{p.name}</dt>,
                  <dd key={`${p.id}-d`}>{(picks[p.id]?.size ?? 0) + fromCsv} nguồn{fromCsv ? ` (${fromCsv} từ danh sách mới)` : ''}; {p.listFields.length ? `${n} đối tượng riêng${p.defaultEntities ? ` + ${p.defaultEntities} có sẵn` : ''}` : 'không cần cấu hình'}</dd>,
                ];
              })}
              <dt>Ngân sách AI</dt><dd>{aiPacks.length ? (budget ? `${fmt(budget)} token/tháng` : 'Tắt') : 'Không dùng'}</dd>
              <dt>API key</dt><dd>Cấp 1 key (đọc và xác minh signal), hiện một lần sau khi tạo</dd>
            </dl>
            {warnings.length > 0 && <div className="warnings"><h3>Lưu ý</h3><ul>{warnings.map((w) => <li key={w}>{w}</li>)}</ul></div>}
            <p className="muted small">Mọi thứ được tạo trong một lần. Nếu có lỗi, không có gì được ghi lại.</p>
          </>
        )}
      </section>

      <div className="wizard-nav">
        {step > 0 && <button className="btn" onClick={() => setStep(step - 1)}>Quay lại</button>}
        {step < STEPS.length - 1
          ? <button className="btn btn-primary" disabled={!!blockers[step]} onClick={() => { setErr(null); setStep(step + 1); }}>Tiếp</button>
          : <button className="btn btn-primary" disabled={busy} onClick={submit}>{busy ? 'Đang tạo…' : 'Tạo tenant'}</button>}
        {blockers[step] && <span className="muted small">{blockers[step]}</span>}
      </div>
    </>
  );
}
