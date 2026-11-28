import { useState } from 'react';
import { api, type ApiError, type Session } from '../api';
import { confirmDialog } from '../dialog';
import { ago, PACK_LABEL, when } from '../format';
import { useApi } from '../hooks';
import { Loading, Notice, RowMenu } from '../ui';

interface Endpoint {
  id: string; label: string; url: string; events: string[]; pack_ids: string[] | null; min_score: string | null;
  enabled: boolean; disabled_reason: string | null; consecutive_failures: number; last_success_at: string | null; last_failure_at: string | null;
  created_at: string; secret_hint: string; last7d: { delivered: number; failed: number; pending: number };
}
interface Delivery {
  id: string; endpoint_id: string; event: string; status: 'pending' | 'delivered' | 'failed'; attempts: number; http_status: number | null;
  error: string | null; next_attempt_at: string; created_at: string; delivered_at: string | null; label: string | null;
}
const EVENT_LABEL: Record<string, string> = { 'signal.created': 'Signal mới', 'signal.status_changed': 'Đổi trạng thái', ping: 'Gửi thử' };
const DELIVERY: Record<Delivery['status'], { text: string; tone: string }> = {
  delivered: { text: 'Đã gửi', tone: 'ok' }, pending: { text: 'Đang chờ gửi lại', tone: 'warn' }, failed: { text: 'Thất bại', tone: 'bad' },
};

function Secret({ value, onDone }: { value: string; onDone: () => void }) {
  return (
    <div className="onetime" role="alert">
      <p><strong>Secret của webhook.</strong> Chỉ hiện một lần. Lưu vào cấu hình của hệ thống nhận (ví dụ biến <code>OIG_WEBHOOK_SECRET</code>) để kiểm tra chữ ký <code>OIG-Signature</code>.</p>
      <code className="key">{value}</code>
      <div className="actions">
        <button className="btn btn-primary" onClick={() => navigator.clipboard?.writeText(value)}>Chép secret</button>
        <button className="btn" onClick={onDone}>Tôi đã lưu secret</button>
      </div>
    </div>
  );
}

/** Admin view of one tenant's integration: webhook endpoints, delivery log, and how to connect. */
export function Integration({ session, tenantId, packIds, onIssueKey }: { session: Session; tenantId: string; packIds: string[]; onIssueKey: () => void }) {
  const base = `/v1/admin/tenants/${tenantId}/webhooks`;
  const { data, error, loading, reload } = useApi<{ data: Endpoint[] }>(session, base);
  const [filter, setFilter] = useState<'' | 'failed'>('');
  const { data: log, reload: reloadLog } = useApi<{ data: Delivery[] }>(session, `${base}/deliveries?limit=50${filter ? `&status=${filter}` : ''}`);
  const [secret, setSecret] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const refresh = () => { reload(); reloadLog(); };

  async function call(path: string, method: string, body?: unknown) {
    try { return await api<any>(session, `${base}${path}`, { method, body }); } catch (e) { setMsg({ ok: false, text: (e as ApiError).message }); return null; }
  }
  async function test(e: Endpoint) {
    if (await call(`/${e.id}/test`, 'POST')) { setMsg({ ok: true, text: `Đã xếp lượt gửi thử tới ${e.label || e.url}. Kết quả hiện trong nhật ký sau vài giây.` }); setTimeout(refresh, 6000); }
  }
  async function toggle(e: Endpoint) {
    if (await call(`/${e.id}`, 'PATCH', { enabled: !e.enabled })) { setMsg({ ok: true, text: e.enabled ? 'Đã tắt webhook.' : 'Đã bật lại webhook.' }); refresh(); }
  }
  async function rotate(e: Endpoint) {
    const ok = await confirmDialog({ title: 'Đổi secret?', tone: 'danger', confirmLabel: 'Đổi secret',
      body: <p>Secret cũ hết hiệu lực ngay. Hệ thống nhận sẽ từ chối các lần gửi tiếp theo cho tới khi được cập nhật secret mới.</p> });
    if (!ok) return;
    const r = await call(`/${e.id}/rotate-secret`, 'POST');
    if (r) setSecret(r.secret);
  }
  async function remove(e: Endpoint) {
    const ok = await confirmDialog({ title: `Xoá webhook ${e.label || e.url}?`, tone: 'danger', confirmLabel: 'Xoá webhook',
      body: <p>OIG ngừng gửi tới địa chỉ này. Nhật ký gửi của webhook cũng bị xoá.</p> });
    if (ok && (await call(`/${e.id}`, 'DELETE') !== null)) { setMsg({ ok: true, text: 'Đã xoá webhook.' }); refresh(); }
  }
  async function redeliver(d: Delivery) {
    if (await call(`/deliveries/${d.id}/redeliver`, 'POST')) { setMsg({ ok: true, text: 'Đã xếp lượt gửi lại.' }); setTimeout(refresh, 6000); }
  }

  if (loading && !data) return <Loading />;
  if (error) return <Notice kind="error">{error}</Notice>;
  const names = new Map((data?.data ?? []).map((e) => [e.id, e.label || new URL(e.url).host]));

  return (
    <>
      {secret && <Secret value={secret} onDone={() => setSecret(null)} />}
      {msg && <Notice kind={msg.ok ? 'info' : 'error'}>{msg.text}</Notice>}

      <section className="integ">
        <div className="integ-head">
          <h2>Webhook</h2>
          {!adding && <button className="btn btn-primary btn-small" onClick={() => setAdding(true)}>Thêm webhook</button>}
        </div>
        <p className="muted small">OIG gửi <code>POST</code> tới hệ thống của tenant ngay khi có signal mới hoặc signal đổi trạng thái. Gửi lỗi thì thử lại 7 lần trong khoảng 45 giờ; lỗi 50 lần liên tiếp hoặc nhận <code>410</code> thì webhook tự tắt.</p>
        {adding && <AddForm packIds={packIds} onCancel={() => setAdding(false)} onSave={async (body) => {
          const r = await call('', 'POST', body);
          if (r) { setSecret(r.secret); setAdding(false); refresh(); }
        }} />}
        {data!.data.length === 0 && !adding && <p className="empty-line">Chưa có webhook. Hệ thống của tenant vẫn có thể đọc signal bằng API key (xem bên dưới).</p>}
        <ul className="integ-list">
          {data!.data.map((e) => (
            <li key={e.id}>
              <span className={`ready-mark ready-mark-${e.enabled ? (e.consecutive_failures ? 'warn' : 'ok') : 'todo'}`} aria-hidden="true" />
              <div>
                <strong>{e.label || new URL(e.url).host}</strong>
                <span className="row-sub"><code>{e.url}</code></span>
                <span className="row-sub">
                  {e.events.map((x) => EVENT_LABEL[x] ?? x).join(', ')}
                  {e.pack_ids ? `; chỉ Pack ${e.pack_ids.map((p) => PACK_LABEL[p] ?? p).join(', ')}` : ''}
                  {e.min_score != null ? `; chỉ signal điểm từ ${Math.round(Number(e.min_score) * 100)}%` : ''}
                  {`; secret …${e.secret_hint}`}
                </span>
                <span className="row-sub">
                  {!e.enabled ? <span className="text-bad">Đã tắt{e.disabled_reason ? `: ${e.disabled_reason}` : ''}. </span>
                    : e.consecutive_failures ? <span className="text-warn">Lỗi {e.consecutive_failures} lần liên tiếp, lần cuối {ago(e.last_failure_at)}. </span>
                    : e.last_success_at ? `Gửi thành công lần cuối ${ago(e.last_success_at)}. ` : 'Chưa gửi lần nào. '}
                  7 ngày qua: {e.last7d.delivered} đã gửi, {e.last7d.failed} thất bại{e.last7d.pending ? `, ${e.last7d.pending} đang chờ` : ''}.
                </span>
              </div>
              <RowMenu label={`Thao tác cho ${e.label || e.url}`} items={[
                { label: 'Gửi thử', run: () => test(e), disabled: !e.enabled },
                { label: e.enabled ? 'Tắt' : 'Bật lại', run: () => toggle(e) },
                { label: 'Đổi secret', run: () => rotate(e) },
                { label: 'Xoá', run: () => remove(e) },
              ]} />
            </li>
          ))}
        </ul>
      </section>

      <section className="integ">
        <div className="integ-head">
          <h2>Nhật ký gửi</h2>
          <span className="tabs">
            <button aria-selected={filter === ''} onClick={() => setFilter('')}>Tất cả</button>
            <button aria-selected={filter === 'failed'} onClick={() => setFilter('failed')}>Thất bại</button>
          </span>
        </div>
        {(log?.data.length ?? 0) === 0 ? <p className="empty-line">Chưa có lần gửi nào.</p> : (
          <table className="rows">
            <thead><tr><th>Lúc</th><th>Sự kiện</th><th>Webhook</th><th>Kết quả</th><th /></tr></thead>
            <tbody>
              {log!.data.map((d) => (
                <tr key={d.id}>
                  <td data-label="Lúc">{when(d.created_at)}</td>
                  <td data-label="Sự kiện">{EVENT_LABEL[d.event] ?? d.event}{d.label ? <span className="row-sub">{d.label}</span> : null}</td>
                  <td data-label="Webhook">{names.get(d.endpoint_id) ?? '–'}</td>
                  <td data-label="Kết quả"><span className={`health health-${DELIVERY[d.status].tone}`}>{DELIVERY[d.status].text}</span>
                    <span className="row-sub">{d.attempts} lần thử{d.http_status ? `, HTTP ${d.http_status}` : ''}{d.error && !d.http_status ? `, ${d.error}` : ''}
                      {d.status === 'pending' && d.attempts > 0 ? `; thử lại lúc ${when(d.next_attempt_at)}` : ''}</span></td>
                  <td className="row-actions">{d.status !== 'pending' && <button className="btn btn-quiet btn-small" onClick={() => redeliver(d)}>Gửi lại</button>}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </section>

      <section className="integ">
        <div className="integ-head"><h2>Kết nối hệ thống của tenant</h2>
          <button className="btn btn-small" onClick={onIssueKey}>Cấp key tích hợp</button></div>
        <p className="muted small">Key tích hợp có quyền đọc, xử lý signal và tự quản lý webhook. Webhook báo ngay khi có thay đổi; nguồn thay đổi dưới đây để hệ thống đọc bù những gì đã lỡ (ví dụ khi máy chủ của tenant tạm ngừng).</p>
        <pre className="integ-code">{`# Đọc bù mọi thay đổi sau con trỏ đã lưu (lưu lại "next" cho lần sau)
curl "https://oig.eduos.vn/v2/signals/changes?after=0&limit=100" \\
  -H "authorization: Bearer <API key>"

# Kiểm tra chữ ký webhook (Node.js)
const [t, v1] = header.split(',').map((p) => p.split('=')[1]);
const ok = crypto.timingSafeEqual(Buffer.from(v1, 'hex'),
  crypto.createHmac('sha256', secret).update(\`\${t}.\${rawBody}\`).digest());
// và từ chối nếu |now - t| > 300 giây`}</pre>
      </section>
    </>
  );
}

function AddForm({ packIds, onSave, onCancel }: { packIds: string[]; onSave: (b: unknown) => Promise<void>; onCancel: () => void }) {
  const [url, setUrl] = useState('');
  const [label, setLabel] = useState('');
  const [events, setEvents] = useState<Set<string>>(new Set(['signal.created', 'signal.status_changed']));
  const [packs, setPacks] = useState<Set<string>>(new Set());
  const [minScore, setMinScore] = useState('');
  const [saving, setSaving] = useState(false);
  const flip = (set: Set<string>, v: string) => { const n = new Set(set); if (n.has(v)) n.delete(v); else n.add(v); return n; };

  return (
    <form className="sugg-form integ-form" onSubmit={async (e) => {
      e.preventDefault(); setSaving(true);
      await onSave({ url: url.trim(), label: label.trim(), events: [...events], packIds: packs.size ? [...packs] : null,
        minScore: minScore === '' ? null : Number(minScore) / 100 });
      setSaving(false);
    }}>
      <label className="field sugg-wide"><span>Địa chỉ nhận (https)</span>
        <input type="url" required value={url} onChange={(e) => setUrl(e.target.value)} placeholder="https://app.ogc.eduos.vn/api/v1/integrations/oig/webhook" /></label>
      <label className="field"><span>Tên gợi nhớ</span><input value={label} maxLength={100} onChange={(e) => setLabel(e.target.value)} placeholder="OGC" /></label>
      <label className="field"><span>Chỉ signal có điểm từ (%)</span>
        <input type="number" min={0} max={100} value={minScore} onChange={(e) => setMinScore(e.target.value)} placeholder="Mọi signal" /></label>
      <fieldset className="field integ-checks"><legend>Sự kiện</legend>
        {['signal.created', 'signal.status_changed'].map((ev) => (
          <label key={ev}><input type="checkbox" checked={events.has(ev)} onChange={() => setEvents(flip(events, ev))} /> {EVENT_LABEL[ev]}</label>
        ))}</fieldset>
      {packIds.length > 1 && (
        <fieldset className="field integ-checks"><legend>Chỉ các Pack (để trống: mọi Pack)</legend>
          {packIds.map((p) => (
            <label key={p}><input type="checkbox" checked={packs.has(p)} onChange={() => setPacks(flip(packs, p))} /> {PACK_LABEL[p] ?? p}</label>
          ))}</fieldset>
      )}
      <div className="sugg-wide sugg-form-actions">
        <button className="btn btn-primary" disabled={saving || events.size === 0}>{saving ? 'Đang lưu…' : 'Thêm webhook'}</button>
        <button type="button" className="btn" onClick={onCancel}>Huỷ</button>
      </div>
    </form>
  );
}
