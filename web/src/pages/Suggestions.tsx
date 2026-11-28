import { useState } from 'react';
import { api, type ApiError, type Session } from '../api';
import { ago, PACK_LABEL, when } from '../format';
import { useApi } from '../hooks';
import { Loading, Notice, PageHead, SectorOptions } from '../ui';
import type { Catalog } from './SourceNew';

type Status = 'pending' | 'accepted' | 'dismissed' | 'unusable';
interface Suggestion {
  id: string; url: string; host: string; site_url: string | null; kind: string; name: string; sector: string | null;
  origin: 'links' | 'pack' | 'ai'; reason: string; status: Status; status_note: string | null; source_id: string | null;
  evidence: { examples?: string[]; packName?: string };
  probe: { itemCount: number; latest: string | null; sample: { title: string | null; url: string | null; publishedAt: string | null }[] } | null;
  alternatives: { url: string; title: string | null; itemCount: number; latest: string | null }[];
  decided_by: string | null; decided_at: string | null; updated_at: string;
}
interface Run { status: 'running' | 'done' | 'failed'; started_at: string; finished_at: string | null; error: string | null;
  stats: { pack?: { added: number }; links?: { added: number }; ai?: { added: number; tokens: number; error?: string }; stoppedEarly?: boolean } }
interface ListResponse { status: Status; counts: Record<Status, number>; lastRun: Run | null; canRun: boolean; suggestions: Suggestion[] }

const TABS: { id: Status; label: string }[] = [
  { id: 'pending', label: 'Chờ duyệt' }, { id: 'accepted', label: 'Đã nhận' },
  { id: 'dismissed', label: 'Đã bỏ qua' }, { id: 'unusable', label: 'Không dùng được' },
];
const ORIGIN: Record<Suggestion['origin'], string> = { pack: 'Từ Pack', links: 'Từ link trong tin', ai: 'AI gợi ý' };

export function Suggestions({ session }: { session: Session }) {
  const [tab, setTab] = useState<Status>('pending');
  const { data, error, loading, reload } = useApi<ListResponse>(session, `/v1/admin/suggestions?status=${tab}`);
  const { data: catalog } = useApi<Catalog>(session, '/v1/admin/catalog');
  const { data: tenants } = useApi<{ data: { id: string; name: string; status: string }[] }>(session, '/v1/admin/tenants');
  const [open, setOpen] = useState<string | null>(null);
  const [msg, setMsg] = useState<{ text: string; ok: boolean } | null>(null);
  const [busy, setBusy] = useState(false);

  async function runNow() {
    setBusy(true); setMsg(null);
    try {
      await api(session, '/v1/admin/suggestions/run', { method: 'POST' });
      setMsg({ text: 'Đã bắt đầu tìm. Thường mất vài phút vì OIG hỏi từng trang theo đúng giới hạn tốc độ; bấm Tải lại để xem kết quả.', ok: true });
      reload();
    } catch (e) { setMsg({ text: (e as ApiError).message, ok: false }); } finally { setBusy(false); }
  }
  async function act(s: Suggestion, action: 'dismiss' | 'restore') {
    try {
      await api(session, `/v1/admin/suggestions/${s.id}/${action}`, { method: 'POST', body: {} });
      setMsg({ text: action === 'dismiss' ? `Đã bỏ qua ${s.host}. Trang này sẽ không được gợi ý lại.` : `Đã đưa ${s.host} về hàng chờ.`, ok: true });
      reload();
    } catch (e) { setMsg({ text: (e as ApiError).message, ok: false }); }
  }

  if (loading && !data) return <Loading />;
  if (error) return <Notice kind="error">{error}</Notice>;
  const run = data!.lastRun;
  const sectors = (catalog?.sectors ?? []).map((x) => x.name);

  return (
    <>
      <PageHead title="Nguồn gợi ý">
        <button className="btn" onClick={reload}>Tải lại</button>
        {data!.canRun && <button className="btn btn-primary" onClick={runNow} disabled={busy || run?.status === 'running'}>
          {run?.status === 'running' ? 'Đang tìm…' : 'Tìm ngay'}</button>}
      </PageHead>
      <p className="lede">
        OIG tự tìm nguồn mới mỗi tuần từ ba chỗ: danh sách nguồn trong các Pack, những trang mà nhiều nguồn đang theo dõi dẫn link tới, và AI gợi ý theo ngành.
        Mỗi gợi ý đã được chạy thử qua robots.txt và policy; chỉ trang trả về tin thật mới vào hàng chờ. Không gì được thêm khi chưa có người nhận.
      </p>
      {run && <p className="muted small run-line">{runLine(run)}</p>}
      {msg && <Notice kind={msg.ok ? 'info' : 'error'}>{msg.text}</Notice>}

      <div className="tabs page-tabs" role="tablist" aria-label="Trạng thái gợi ý">
        {TABS.map((t) => (
          <button key={t.id} role="tab" aria-selected={tab === t.id} onClick={() => { setTab(t.id); setOpen(null); setMsg(null); }}>
            {t.label}<span className="tab-n"> {data!.counts[t.id]}</span>
          </button>
        ))}
      </div>

      {data!.suggestions.length === 0 && (
        <p className="empty-line">{tab === 'pending'
          ? 'Không có gợi ý nào đang chờ. Bấm Tìm ngay, hoặc đợi lần tìm tự động hằng tuần.'
          : 'Chưa có gợi ý nào ở đây.'}</p>
      )}

      <ul className="sugg">
        {data!.suggestions.map((s) => (
          <li key={s.id} className={open === s.id ? 'is-open' : ''}>
            <div className="sugg-main">
              <div>
                <a className="row-title" href={s.site_url ?? s.url} target="_blank" rel="noopener noreferrer">{s.name}</a>
                <span className="row-sub">{s.host}{s.sector ? `, ${s.sector}` : ''}</span>
                <p className="sugg-reason"><span className="sugg-origin">{ORIGIN[s.origin]}</span>{s.reason.replace(/^AI gợi ý cho ngành [^:]+: ?/, '')}</p>
                {s.status === 'pending' && s.probe && (
                  <p className="sugg-probe">Chạy thử: {s.probe.itemCount} tin{s.probe.latest ? `, mới nhất ${ago(s.probe.latest)}` : ''}.
                    {s.probe.sample.filter((x) => x.title).slice(0, 2).map((x, i) => <span key={i} className="sugg-sample">{x.title}</span>)}</p>
                )}
                {s.status !== 'pending' && (
                  <p className="sugg-probe">{statusLine(s)}</p>
                )}
              </div>
              <div className="sugg-actions">
                {s.status === 'pending' && <>
                  <button className="btn btn-primary btn-small" onClick={() => setOpen(open === s.id ? null : s.id)} aria-expanded={open === s.id}>Nhận</button>
                  <button className="btn btn-quiet btn-small" onClick={() => act(s, 'dismiss')}>Bỏ qua</button>
                </>}
                {s.status === 'unusable' && <button className="btn btn-quiet btn-small" onClick={() => act(s, 'dismiss')}>Bỏ qua hẳn</button>}
                {s.status === 'dismissed' && <button className="btn btn-small" onClick={() => act(s, 'restore')}>Khôi phục</button>}
                {s.status === 'accepted' && s.source_id && <a className="btn btn-small" href={`#/admin/sources/${s.source_id}`}>Mở nguồn</a>}
              </div>
            </div>
            {open === s.id && (
              <AcceptForm session={session} s={s} sectors={sectors} packs={catalog?.packs ?? []}
                tenants={(tenants?.data ?? []).filter((t) => t.status === 'active')}
                onDone={(text) => { setOpen(null); setMsg({ text, ok: true }); reload(); }} />
            )}
          </li>
        ))}
      </ul>
      <SectorOptions id="sugg-sectors" sectors={sectors} />
    </>
  );
}

function runLine(r: Run): string {
  if (r.status === 'running') return `Đang tìm, bắt đầu ${ago(r.started_at)}.`;
  if (r.status === 'failed') return `Lần tìm gần nhất (${when(r.started_at)}) bị lỗi: ${r.error ?? 'không rõ'}.`;
  const s = r.stats;
  const added = (s.pack?.added ?? 0) + (s.links?.added ?? 0) + (s.ai?.added ?? 0);
  const parts = [`Lần tìm gần nhất ${ago(r.finished_at ?? r.started_at)}: thêm ${added} gợi ý`];
  if (s.ai?.tokens) parts.push(`AI dùng ${s.ai.tokens.toLocaleString('vi-VN')} token (không tính vào tenant)`);
  if (s.ai?.error) parts.push('AI không trả lời được');
  if (s.stoppedEarly) parts.push('dừng sớm để không hỏi quá nhiều trang một lần, lần sau tìm tiếp');
  return parts.join('; ') + '.';
}

function statusLine(s: Suggestion): string {
  const who = s.decided_by ? s.decided_by.replace(/^admin:/, '') : null;
  if (s.status === 'accepted') return `Đã nhận ${when(s.decided_at)}${who ? ` bởi ${who}` : ''}.`;
  if (s.status === 'dismissed') return `Đã bỏ qua ${when(s.decided_at)}${who ? ` bởi ${who}` : ''}${s.status_note ? `: ${s.status_note}` : ''}.`;
  return `${s.status_note ?? 'Không lấy được tin'}. OIG thử lại sau 30 ngày.`;
}

function AcceptForm({ session, s, sectors, packs, tenants, onDone }: {
  session: Session; s: Suggestion; sectors: string[]; packs: Catalog['packs']; tenants: { id: string; name: string }[]; onDone: (text: string) => void;
}) {
  const [name, setName] = useState(s.name);
  const [sector, setSector] = useState(s.sector ?? '');
  const [url, setUrl] = useState(s.url);
  const [tenantId, setTenantId] = useState('');
  const [packId, setPackId] = useState('');
  const [err, setErr] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const feeds = [{ url: s.url, title: s.name, itemCount: s.probe?.itemCount ?? 0 }, ...s.alternatives];

  async function save(e: React.FormEvent) {
    e.preventDefault();
    if (tenantId && !packId) { setErr('Chọn Pack để gắn nguồn cho tenant.'); return; }
    setSaving(true); setErr(null);
    try {
      const r = await api<{ attached: boolean; existed: boolean }>(session, `/v1/admin/suggestions/${s.id}/accept`, { method: 'POST', body: {
        name: name.trim(), sector: sector.trim(), url, ...(tenantId ? { attach: { tenantId, packId } } : {}),
      } });
      const t = tenants.find((x) => x.id === tenantId);
      if (r.existed) { onDone(`Nguồn này đã có sẵn trong hệ thống${r.attached && t ? ` và đã được gắn cho ${t.name}` : ''}; gợi ý được đánh dấu là đã nhận.`); return; }
      onDone(r.attached && t ? `Đã thêm nguồn “${name.trim()}” và gắn cho ${t.name}. OIG thu thập lần đầu ngay bây giờ.`
        : `Đã thêm nguồn “${name.trim()}”. Nguồn chỉ được thu thập khi có tenant gắn vào.`);
    } catch (e2) { setErr((e2 as ApiError).message); } finally { setSaving(false); }
  }

  return (
    <form className="sugg-form" onSubmit={save}>
      <label className="field"><span>Tên nguồn</span><input value={name} onChange={(e) => setName(e.target.value)} required maxLength={200} /></label>
      <label className="field"><span>Ngành</span><input list="sugg-sectors" value={sector} onChange={(e) => setSector(e.target.value)} maxLength={60} placeholder="Không bắt buộc" /></label>
      {feeds.length > 1 && (
        <label className="field sugg-wide"><span>Feed</span>
          <select value={url} onChange={(e) => setUrl(e.target.value)}>
            {feeds.map((f) => <option key={f.url} value={f.url}>{f.title ? `${f.title} – ` : ''}{f.url} ({f.itemCount} tin)</option>)}
          </select></label>
      )}
      <label className="field"><span>Gắn cho tenant</span>
        <select value={tenantId} onChange={(e) => setTenantId(e.target.value)}>
          <option value="">Chưa gắn</option>
          {tenants.map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}
        </select></label>
      <label className="field"><span>Pack</span>
        <select value={packId} onChange={(e) => setPackId(e.target.value)} disabled={!tenantId}>
          <option value="">Chọn Pack</option>
          {packs.map((p) => <option key={p.id} value={p.id}>{PACK_LABEL[p.id] ?? p.id}</option>)}
        </select></label>
      {err && <p className="form-error sugg-wide" role="alert">{err}</p>}
      <div className="sugg-wide sugg-form-actions">
        <button className="btn btn-primary" disabled={saving}>{saving ? 'Đang thêm…' : 'Thêm nguồn'}</button>
      </div>
    </form>
  );
}
