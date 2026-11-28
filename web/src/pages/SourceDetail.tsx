import { useEffect, useState, type FormEvent } from 'react';
import { api, type Session } from '../api';
import { ago, hostOf, PACK_LABEL, when } from '../format';
import { useApi } from '../hooks';
import { Loading, Notice } from '../ui';
import type { Catalog } from './SourceNew';

interface Detail {
  source: {
    id: string; kind: string; category: string; name: string; url: string; enabled: boolean;
    fetch_interval_minutes: number; min_interval_ms: number | null; retention_days: number;
    respect_robots: boolean; terms_notes: string | null; terms_reviewed_at: string | null;
    config: Record<string, unknown>; created_at: string; last_fetched_at: string | null;
  };
  subscriptions: { tenant_id: string; tenant_slug: string; tenant_name: string; pack_id: string; pack_config: Record<string, unknown>; enabled: boolean }[];
  evidence: { id: string; fetched_at: string; http_status: number; byte_size: number; unchanged: boolean; purged: boolean; adapter: string; adapter_version: string }[];
  decisions: { id: number; action: string; decision: string | null; reason: string | null; at: string }[];
  documents: { id: string; title: string | null; canonical_url: string | null; published_at: string | null; first_seen_at: string; language: string | null; near_duplicate: boolean }[];
  document_count: number;
}
interface TenantRow { id: string; slug: string; name: string }

function PackConfigFields({ fields, value, onChange }: {
  fields: Catalog['packs'][number]['configFields']; value: Record<string, unknown>; onChange: (v: Record<string, unknown>) => void;
}) {
  return (
    <>
      {fields.map((f) => (
        <label key={f.name} className="field field-wide">
          <span>{f.label}</span>
          {f.type === 'lines' ? (
            <textarea rows={3} value={Array.isArray(value[f.name]) ? (value[f.name] as string[]).join('\n') : ''}
              onChange={(e) => {
                const lines = e.target.value.split('\n').map((l) => l.trim());
                onChange({ ...value, [f.name]: lines.some(Boolean) ? lines : undefined });
              }} />
          ) : (
            <input type={f.type === 'number' ? 'number' : 'text'} value={String(value[f.name] ?? '')}
              onChange={(e) => onChange({ ...value, [f.name]: f.type === 'number' ? Number(e.target.value) : e.target.value })} />
          )}
          {f.help && <small className="muted">{f.help}</small>}
        </label>
      ))}
    </>
  );
}

const clean = (v: Record<string, unknown>) =>
  Object.fromEntries(Object.entries(v).map(([k, x]) => [k, Array.isArray(x) ? x.filter(Boolean) : x]).filter(([, x]) => x !== undefined && !(Array.isArray(x) && x.length === 0)));

export function SourceDetail({ session, id, created }: { session: Session; id: string; created: boolean }) {
  const { data, error, loading, reload } = useApi<Detail>(session, `/v1/admin/sources/${id}`);
  const { data: catalog } = useApi<Catalog>(session, '/v1/admin/catalog');
  const { data: tenants } = useApi<{ data: TenantRow[] }>(session, '/v1/admin/tenants');
  const [form, setForm] = useState<{ name: string; interval: number; retention: number; minInterval: string; terms: string; selector: string } | null>(null);
  const [msg, setMsg] = useState<{ kind: 'ok' | 'error'; text: string } | null>(null);
  const [sub, setSub] = useState<{ tenantId: string; packId: string; config: Record<string, unknown> }>({ tenantId: '', packId: 'referral', config: {} });
  const [editing, setEditing] = useState<string | null>(null);
  const [editCfg, setEditCfg] = useState<Record<string, unknown>>({});

  useEffect(() => {
    if (!data) return;
    const s = data.source;
    setForm({
      name: s.name, interval: s.fetch_interval_minutes, retention: s.retention_days,
      minInterval: s.min_interval_ms ? String(s.min_interval_ms / 1000) : '', terms: s.terms_notes ?? '',
      selector: typeof s.config.selector === 'string' ? s.config.selector : '',
    });
  }, [data]);

  if (loading && !data) return <Loading />;
  if (error) return <Notice kind="error">{error === 'not found' ? 'Không tìm thấy nguồn này.' : error}</Notice>;
  if (!data || !form) return null;
  const s = data.source;
  const say = (kind: 'ok' | 'error', text: string) => setMsg({ kind, text });

  async function patch(body: Record<string, unknown>, ok: string) {
    try { await api(session, `/v1/admin/sources/${id}`, { method: 'PATCH', body }); say('ok', ok); reload(); }
    catch (e) { say('error', (e as Error).message); }
  }
  async function saveSettings(e: FormEvent) {
    e.preventDefault();
    const body: Record<string, unknown> = {
      name: form!.name.trim(), fetchIntervalMinutes: Math.max(5, form!.interval), retentionDays: Math.max(1, form!.retention),
      minIntervalMs: form!.minInterval ? Math.max(1000, Math.round(Number(form!.minInterval) * 1000)) : null,
      termsNotes: form!.terms.trim() || null,
    };
    if (s.kind === 'http') {
      const { selector: _old, ...rest } = s.config;
      body.config = form!.selector.trim() ? { ...rest, selector: form!.selector.trim() } : rest;
    }
    await patch(body, 'Đã lưu cấu hình.');
  }
  async function collect() {
    try { await api(session, `/v1/admin/sources/${id}/collect`, { method: 'POST' }); say('ok', 'Đã đưa vào hàng đợi thu thập. Bấm Tải lại sau vài giây để xem kết quả.'); }
    catch (e) { say('error', (e as Error).message); }
  }
  async function subscribe(e: FormEvent) {
    e.preventDefault();
    try {
      await api(session, `/v1/admin/tenants/${sub.tenantId}/subscriptions`, { method: 'POST', body: { sourceId: id, packId: sub.packId, packConfig: clean(sub.config) } });
      say('ok', 'Đã gắn nguồn cho tenant.'); setSub({ ...sub, tenantId: '', config: {} }); reload();
    } catch (e2) { say('error', (e2 as Error).message); }
  }
  async function saveSubConfig(t: Detail['subscriptions'][number]) {
    try {
      await api(session, `/v1/admin/tenants/${t.tenant_id}/subscriptions`, { method: 'POST', body: { sourceId: id, packId: t.pack_id, packConfig: clean(editCfg) } });
      setEditing(null); say('ok', `Đã lưu cấu hình Pack cho ${t.tenant_name}.`); reload();
    } catch (e) { say('error', (e as Error).message); }
  }
  async function unsubscribe(t: Detail['subscriptions'][number]) {
    if (!confirm(`Gỡ nguồn này khỏi ${t.tenant_name}? Signal đã có vẫn được giữ.`)) return;
    try { await api(session, `/v1/admin/tenants/${t.tenant_id}/subscriptions/${id}/${t.pack_id}`, { method: 'DELETE' }); say('ok', `Đã gỡ khỏi ${t.tenant_name}.`); reload(); }
    catch (e) { say('error', (e as Error).message); }
  }

  const packFields = (packId: string) => catalog?.packs.find((p) => p.id === packId)?.configFields ?? [];
  const lastDecision = data.decisions.find((d) => (d.action === 'fetch' || d.action === 'fetch.config_error') && !(d.reason ?? '').startsWith('rate_limit'));

  return (
    <>
      <p className="crumb"><a href="#/admin/sources">Nguồn</a></p>
      <header className="detail-head">
        <h1 className="detail-title">{s.name}</h1>
        <div className="detail-meta">
          <span className={s.enabled ? 'ok' : 'muted'}>{s.enabled ? 'Đang chạy' : 'Tạm dừng'}</span>
          <span>{s.kind}, {s.category}</span>
          <span className="wrap-any">{hostOf(s.url)}</span>
          <span>{data.document_count} tài liệu</span>
          <span>Thu thập gần nhất {ago(s.last_fetched_at)}</span>
        </div>
        <p className="muted small wrap-any">{s.url}</p>
      </header>
      {created && data.subscriptions.length === 0 && <Notice>Đã lưu nguồn. Gắn nó cho một tenant bên dưới để bắt đầu tạo signal.</Notice>}
      {msg && <Notice kind={msg.kind === 'error' ? 'error' : 'info'}>{msg.text}</Notice>}
      {lastDecision?.decision === 'deny' && <Notice kind="error">Lần gần nhất bị chặn: {lastDecision.reason}</Notice>}

      <div className="actions">
        <button className="btn btn-primary" onClick={collect} disabled={!s.enabled}>Thu thập ngay</button>
        <button className="btn" onClick={() => patch({ enabled: !s.enabled }, s.enabled ? 'Đã tạm dừng nguồn.' : 'Đã bật lại nguồn.')}>{s.enabled ? 'Tạm dừng' : 'Bật lại'}</button>
        <button className="btn btn-quiet" onClick={reload}>Tải lại</button>
      </div>

      <section aria-labelledby="subs-h">
        <h2 id="subs-h">Tenant đang dùng nguồn này</h2>
        {data.subscriptions.length === 0 ? <p className="muted">Chưa tenant nào. Nguồn chỉ được thu thập khi có ít nhất một tenant.</p> : (
          <table className="rows">
            <thead><tr><th>Tenant</th><th>Domain Pack</th><th>Cấu hình Pack</th><th><span className="sr-only">Thao tác</span></th></tr></thead>
            <tbody>
              {data.subscriptions.map((t) => (
                <tr key={`${t.tenant_id}-${t.pack_id}`}>
                  <td><span className="row-title">{t.tenant_name}</span><span className="row-sub">{t.tenant_slug}</span></td>
                  <td data-label="Pack">{PACK_LABEL[t.pack_id] ?? t.pack_id}</td>
                  <td data-label="Cấu hình">
                    {editing === `${t.tenant_id}-${t.pack_id}` ? (
                      <div className="subform">
                        <PackConfigFields fields={packFields(t.pack_id)} value={editCfg} onChange={setEditCfg} />
                        <div className="actions"><button className="btn btn-small btn-primary" onClick={() => saveSubConfig(t)}>Lưu</button><button className="btn btn-small" onClick={() => setEditing(null)}>Huỷ</button></div>
                      </div>
                    ) : Object.keys(t.pack_config).length ? <code className="small wrap-any">{JSON.stringify(t.pack_config)}</code> : <span className="muted">Mặc định</span>}
                  </td>
                  <td className="row-actions">
                    {packFields(t.pack_id).length > 0 && editing !== `${t.tenant_id}-${t.pack_id}` &&
                      <button className="btn btn-small" onClick={() => { setEditing(`${t.tenant_id}-${t.pack_id}`); setEditCfg(t.pack_config); }}>Sửa cấu hình</button>}
                    <button className="btn btn-small btn-quiet" onClick={() => unsubscribe(t)}>Gỡ</button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
        <form className="form-grid subform" onSubmit={subscribe}>
          <label className="field">
            <span>Gắn cho tenant</span>
            <select required value={sub.tenantId} onChange={(e) => setSub({ ...sub, tenantId: e.target.value })}>
              <option value="">Chọn tenant</option>
              {tenants?.data.map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}
            </select>
          </label>
          <label className="field">
            <span>Domain Pack</span>
            <select value={sub.packId} onChange={(e) => setSub({ ...sub, packId: e.target.value, config: {} })}>
              {catalog?.packs.map((p) => <option key={p.id} value={p.id}>{PACK_LABEL[p.id] ?? p.id}</option>)}
            </select>
          </label>
          <PackConfigFields fields={packFields(sub.packId)} value={sub.config} onChange={(c) => setSub({ ...sub, config: c })} />
          <div className="actions field-wide"><button className="btn btn-primary" disabled={!sub.tenantId}>Gắn nguồn</button></div>
        </form>
      </section>

      <section aria-labelledby="cfg-h">
        <h2 id="cfg-h">Cấu hình</h2>
        <form className="form-grid" onSubmit={saveSettings}>
          <label className="field"><span>Tên hiển thị</span><input required value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} /></label>
          <label className="field"><span>Thu thập mỗi (phút)</span><input type="number" min={5} value={form.interval} onChange={(e) => setForm({ ...form, interval: Number(e.target.value) })} /></label>
          <label className="field"><span>Khoảng cách tối thiểu giữa 2 request tới host (giây)</span><input type="number" min={1} placeholder="Mặc định 5" value={form.minInterval} onChange={(e) => setForm({ ...form, minInterval: e.target.value })} /></label>
          <label className="field"><span>Giữ nội dung gốc (ngày)</span><input type="number" min={1} value={form.retention} onChange={(e) => setForm({ ...form, retention: Number(e.target.value) })} /><small className="muted">Sau thời hạn này, hash, URL và thời điểm thu thập vẫn được giữ làm bằng chứng.</small></label>
          {s.kind === 'http' && <label className="field"><span>Vùng nội dung (CSS selector)</span><input value={form.selector} placeholder="main" onChange={(e) => setForm({ ...form, selector: e.target.value })} /></label>}
          <label className="field field-wide"><span>Ghi chú điều khoản sử dụng</span><input value={form.terms} onChange={(e) => setForm({ ...form, terms: e.target.value })} />
            {s.terms_reviewed_at && <small className="muted">Đã xem xét {when(s.terms_reviewed_at)}</small>}</label>
          <div className="actions field-wide"><button className="btn btn-primary">Lưu cấu hình</button></div>
        </form>
        <p className="muted small">Địa chỉ, loại và nhóm của nguồn không sửa được, để chuỗi bằng chứng không bị lẫn. Cần đổi thì tạo nguồn mới và tạm dừng nguồn này.</p>
      </section>

      <section aria-labelledby="hist-h">
        <h2 id="hist-h">Lịch sử thu thập</h2>
        {data.evidence.length === 0 ? <p className="muted">Chưa có lần thu thập nào.</p> : (
          <table className="rows compact">
            <thead><tr><th>Lúc</th><th>HTTP</th><th className="num">Kích thước</th><th>Nội dung</th></tr></thead>
            <tbody>{data.evidence.map((e) => (
              <tr key={e.id}>
                <td className="nowrap">{when(e.fetched_at)}</td>
                <td data-label="HTTP" className={e.http_status >= 400 ? 'bad' : ''}>{e.http_status}</td>
                <td data-label="Kích thước" className="num">{(e.byte_size / 1024).toFixed(1)} KB</td>
                <td data-label="Nội dung">{e.unchanged ? <span className="muted">Không đổi so với lần trước</span> : e.purged ? <span className="muted">Đã xoá nội dung gốc (hết hạn lưu)</span> : 'Mới'}</td>
              </tr>))}</tbody>
          </table>
        )}
      </section>

      <section aria-labelledby="dec-h">
        <h2 id="dec-h">Quyết định của policy gần đây</h2>
        {data.decisions.length === 0 ? <p className="muted">Chưa có.</p> : (
          <table className="rows compact">
            <thead><tr><th>Lúc</th><th>Quyết định</th><th>Lý do</th></tr></thead>
            <tbody>{data.decisions.map((d) => (
              <tr key={d.id}>
                <td className="nowrap">{when(d.at)}</td>
                <td data-label="Quyết định">{d.decision === 'allow' ? <span className="ok">Cho phép</span>
                  : (d.reason ?? '').startsWith('rate_limit') ? <span className="wait">Chờ lượt</span>
                  : <span className="bad">{d.action === 'fetch.config_error' ? 'Thiếu cấu hình' : 'Từ chối'}</span>}</td>
                <td className="wrap">{d.reason}</td>
              </tr>))}</tbody>
          </table>
        )}
      </section>

      <section aria-labelledby="docs-h">
        <h2 id="docs-h">Tài liệu mới nhất</h2>
        {data.documents.length === 0 ? <p className="muted">Chưa có tài liệu.</p> : (
          <ul className="plain-list wide">
            {data.documents.map((d) => (
              <li key={d.id}>
                <span>{d.canonical_url && /^https?:/i.test(d.canonical_url) ? <a href={d.canonical_url} target="_blank" rel="noopener noreferrer">{d.title || d.canonical_url}</a> : (d.title || '(không tiêu đề)')}
                  {d.near_duplicate && <span className="muted small"> gần trùng bài khác</span>}</span>
                <span className="muted small nowrap">{d.published_at ? `đăng ${ago(d.published_at)}` : `thấy ${ago(d.first_seen_at)}`}</span>
              </li>))}
          </ul>
        )}
      </section>
    </>
  );
}
