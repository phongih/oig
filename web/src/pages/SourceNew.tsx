import { useState } from 'react';
import { api, type Session } from '../api';
import { useApi } from '../hooks';
import { go } from '../router';
import { Loading, Notice, PageHead, SectorOptions } from '../ui';
import { when } from '../format';

export interface TemplateField { name: string; label: string; placeholder?: string; help?: string; required?: boolean; options?: { value: string; label: string }[] }
export interface Template { id: string; label: string; description: string; fields: TemplateField[]; needsProvider?: string; discover?: boolean }
export interface Catalog {
  templates: Template[];
  providers: Record<string, { configured: boolean; missing: string[] }>;
  sectors?: { name: string; sources: number }[];
  packs: { id: string; version: string; description: string; configFields: { name: string; label: string; type: 'lines' | 'text' | 'number'; help?: string }[] }[];
}
interface Draft { kind: string; category: string; sector?: string; name: string; url: string; respectRobots: boolean; fetchIntervalMinutes: number; termsNotes?: string; config: Record<string, unknown> }
interface Probe {
  ok: boolean; stage: string; message: string; httpStatus?: number; itemCount?: number;
  decision?: { decision: string; rule: string; reason: string };
  sample?: { title?: string; url?: string; publishedAt?: string; text: string }[];
}
interface Feed { url: string; title: string | null; type: string; itemCount: number; latest: string | null }

const CATEGORY_LABEL: Record<string, string> = { web: 'Web công khai', developer: 'Nền tảng lập trình', community: 'Cộng đồng', authorized: 'Được cấp quyền (API chính thức)' };

export function SourceNew({ session }: { session: Session }) {
  const { data: catalog, error } = useApi<Catalog>(session, '/v1/admin/catalog');
  const [tpl, setTpl] = useState<Template | null>(null);
  const [fields, setFields] = useState<Record<string, string>>({});
  const [feeds, setFeeds] = useState<Feed[] | null>(null);
  const [feedNote, setFeedNote] = useState<string | null>(null);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [probe, setProbe] = useState<Probe | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);

  if (error) return <Notice kind="error">{error}</Notice>;
  if (!catalog) return <Loading />;

  const reset = (t: Template | null) => { setTpl(t); setFields({}); setFeeds(null); setFeedNote(null); setDraft(null); setProbe(null); setErr(null); };
  const setField = (k: string, v: string) => { setFields((f) => ({ ...f, [k]: v })); setDraft(null); setProbe(null); };

  async function makeDraft(extra: Record<string, string> = {}) {
    setErr(null); setProbe(null);
    try {
      const r = await api<{ draft: Draft }>(session, `/v1/admin/templates/${tpl!.id}/draft`, { method: 'POST', body: { fields: { ...fields, ...extra } } });
      setDraft(r.draft);
      return r.draft;
    } catch (e) { setErr((e as Error).message); return null; }
  }

  async function discover() {
    setBusy('discover'); setErr(null); setFeeds(null); setFeedNote(null); setDraft(null);
    try {
      const r = await api<{ feeds: Feed[]; note?: string }>(session, '/v1/admin/discover', { method: 'POST', body: { url: fields.url } });
      setFeeds(r.feeds); setFeedNote(r.note ?? null);
    } catch (e) { setErr((e as Error).message); } finally { setBusy(null); }
  }

  async function test(d: Draft | null = draft) {
    if (!d) return;
    setBusy('probe'); setErr(null);
    try { setProbe(await api<Probe>(session, '/v1/admin/probe', { method: 'POST', body: { draft: d } })); }
    catch (e) { setErr((e as Error).message); } finally { setBusy(null); }
  }

  async function save() {
    if (!draft) return;
    setBusy('save'); setErr(null);
    try {
      const r = await api<{ id: string }>(session, '/v1/admin/sources', { method: 'POST', body: draft });
      go(`/admin/sources/${r.id}?created=1`);
    } catch (e) { setErr((e as Error).message === 'source URL already registered' ? 'Nguồn với địa chỉ này đã có. Mở danh sách Nguồn để quản lý nó.' : (e as Error).message); }
    finally { setBusy(null); }
  }

  const provider = tpl?.needsProvider ? catalog.providers[tpl.needsProvider] : undefined;
  const blocked = probe && !probe.ok && probe.stage === 'policy' && probe.decision?.rule !== 'rate_limit';

  return (
    <>
      <p className="crumb"><a href="#/admin/sources">Nguồn</a></p>
      <PageHead title="Thêm nguồn" />

      <section aria-labelledby="step1">
        <h2 id="step1" className="step">Loại nguồn</h2>
        <div className="choices" role="radiogroup" aria-label="Loại nguồn">
          {catalog.templates.map((t) => {
            const p = t.needsProvider ? catalog.providers[t.needsProvider] : undefined;
            return (
              <button key={t.id} type="button" role="radio" aria-checked={tpl?.id === t.id}
                className={`choice ${tpl?.id === t.id ? 'on' : ''}`} onClick={() => reset(t)}>
                <span className="choice-label">{t.label}</span>
                <span className="choice-desc">{t.description}</span>
                {p && !p.configured && <span className="choice-warn">Chưa có credential: {p.missing.join(', ')}</span>}
              </button>
            );
          })}
        </div>
      </section>

      {tpl && (
        <section aria-labelledby="step2">
          <h2 id="step2" className="step">Thông tin</h2>
          {provider && !provider.configured && (
            <Notice>Nguồn loại này cần {provider.missing.join(', ')} trong file <code>.env</code> trên máy chủ. Bạn vẫn lưu được nguồn; nó sẽ bắt đầu thu thập khi credential có mặt.</Notice>
          )}
          <div className="form-grid">
            {tpl.fields.map((f) => (
              <label key={f.name} className="field">
                <span>{f.label}{f.required ? '' : ' (không bắt buộc)'}</span>
                {f.options ? (
                  <select value={fields[f.name] ?? f.options[0]!.value} onChange={(e) => setField(f.name, e.target.value)}>
                    {f.options.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
                  </select>
                ) : (
                  <input value={fields[f.name] ?? ''} placeholder={f.placeholder} onChange={(e) => setField(f.name, e.target.value)} />
                )}
                {f.help && <small className="muted">{f.help}</small>}
              </label>
            ))}
            <label className="field">
              <span>Tên hiển thị (không bắt buộc)</span>
              <input value={fields.name ?? ''} onChange={(e) => setField('name', e.target.value)} placeholder="OIG tự đặt nếu để trống" />
            </label>
          </div>
          <div className="actions">
            {tpl.discover
              ? <button className="btn btn-primary" disabled={!fields.url || busy !== null} onClick={discover}>{busy === 'discover' ? 'Đang tìm feed…' : 'Tìm feed'}</button>
              : <button className="btn btn-primary" disabled={busy !== null} onClick={async () => { const d = await makeDraft(); if (d) await test(d); }}>{busy === 'probe' ? 'Đang chạy thử…' : 'Chạy thử'}</button>}
          </div>

          {feeds && (
            <div className="feeds">
              {feeds.length === 0 && <Notice>{feedNote}</Notice>}
              {feeds.map((f) => (
                <button key={f.url} type="button" className={`choice ${draft?.url === f.url ? 'on' : ''}`}
                  onClick={async () => { const d = await makeDraft({ url: f.url, name: fields.name || f.title || '' }); if (d) await test(d); }}>
                  <span className="choice-label">{f.title ?? f.url}</span>
                  <span className="choice-desc">{f.url}</span>
                  <span className="choice-desc">{f.type.toUpperCase() === 'ATOM' ? 'Atom' : 'RSS'}, {f.itemCount} mục{f.latest ? `, mới nhất ${when(f.latest)}` : ''}</span>
                </button>
              ))}
              {feeds.length > 0 && <p className="muted small">Chọn một feed để chạy thử.</p>}
            </div>
          )}
        </section>
      )}

      {err && <p className="form-error" role="alert">{err}</p>}

      {draft && (
        <section aria-labelledby="step3">
          <h2 id="step3" className="step">Chạy thử và lưu</h2>
          <dl className="kv">
            <dt>Địa chỉ</dt><dd className="wrap-any">{draft.url}</dd>
            <dt>Nhóm</dt><dd>{CATEGORY_LABEL[draft.category] ?? draft.category}{draft.respectRobots ? ', tôn trọng robots.txt' : ', truy cập qua API theo điều khoản của nền tảng'}</dd>
          </dl>
          <div className="form-grid">
            <label className="field">
              <span>Tên hiển thị</span>
              <input value={draft.name} onChange={(e) => setDraft({ ...draft, name: e.target.value })} />
            </label>
            <label className="field">
              <span>Ngành</span>
              <input list="sector-list-new" maxLength={60} value={draft.sector ?? ''} placeholder="Ví dụ: Giáo dục, Bất động sản, Ngoại ngữ"
                onChange={(e) => setDraft({ ...draft, sector: e.target.value })} />
              <SectorOptions id="sector-list-new" sectors={(catalog?.sectors ?? []).map((x) => x.name)} />
              <small className="muted">Để nhóm nguồn trong trang quản trị. Không ảnh hưởng tới việc thu thập.</small>
            </label>
            <label className="field">
              <span>Thu thập mỗi (phút)</span>
              <input type="number" min={5} value={draft.fetchIntervalMinutes} onChange={(e) => setDraft({ ...draft, fetchIntervalMinutes: Math.max(5, Number(e.target.value) || 5) })} />
            </label>
            <label className="field field-wide">
              <span>Ghi chú điều khoản sử dụng{draft.category === 'authorized' ? ' (bắt buộc)' : ''}</span>
              <input value={draft.termsNotes ?? ''} onChange={(e) => setDraft({ ...draft, termsNotes: e.target.value })} placeholder="Ví dụ: RSS công khai, điều khoản của trang cho phép" />
            </label>
          </div>

          {busy === 'probe' && <Loading />}
          {probe && (
            <div className={`probe ${probe.ok ? 'probe-ok' : 'probe-bad'}`} role="status">
              <p className="probe-head">{probe.ok ? 'Chạy thử thành công' : 'Chạy thử chưa thành công'}: {probe.message}</p>
              {probe.decision && <p className="small">Policy: {probe.decision.decision === 'allow' ? 'cho phép' : 'từ chối'} ({probe.decision.reason}){probe.httpStatus ? `, HTTP ${probe.httpStatus}` : ''}</p>}
              {probe.stage === 'config' && <p className="small">Thiếu cấu hình trên máy chủ. Lưu được, nhưng nguồn sẽ chỉ chạy khi cấu hình có mặt.</p>}
              {probe.sample && probe.sample.length > 0 && (
                <ul className="sample">
                  {probe.sample.map((s, i) => (
                    <li key={i}><strong>{s.title || '(không tiêu đề)'}</strong>{s.publishedAt && <span className="muted small"> {when(s.publishedAt)}</span>}<br /><span className="muted small">{s.text}</span></li>
                  ))}
                </ul>
              )}
            </div>
          )}
          <div className="actions">
            <button className="btn" disabled={busy !== null} onClick={() => test()}>Chạy thử lại</button>
            <button className="btn btn-primary" disabled={busy !== null || !probe || !!blocked || (draft.category === 'authorized' && !draft.termsNotes?.trim())} onClick={save}>
              {busy === 'save' ? 'Đang lưu…' : 'Lưu nguồn'}
            </button>
          </div>
          {blocked && <p className="form-error">Policy từ chối nguồn này, nên OIG sẽ không thu thập được. Chọn trang khác hoặc loại nguồn khác.</p>}
          {!probe && <p className="muted small">Chạy thử trước khi lưu.</p>}
        </section>
      )}
    </>
  );
}
