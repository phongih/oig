import { useState } from 'react';
import { api, type Session } from '../api';
import { useApi } from '../hooks';
import { Notice, PageHead, SectorOptions } from '../ui';

interface Row {
  index: number; status: 'new' | 'exists' | 'duplicate' | 'invalid'; error?: string; sourceId?: string; created?: boolean;
  draft: { name?: string; url?: string; kind?: string; category?: string; sector?: string | null };
}
interface Result { format: 'csv' | 'json'; dryRun: boolean; created: number; attached: number; rows: Row[]; counts: { new: number; exists: number; invalid: number } }

const STATUS: Record<Row['status'], string> = { new: 'Sẽ thêm', exists: 'Đã có', duplicate: 'Trùng trong file', invalid: 'Lỗi' };
const PACK_NAME: Record<string, string> = { referral: 'Referral', education: 'Thị trường giáo dục' };

const SAMPLE = `tên,url,ngành,chu kỳ
VnExpress Giáo dục,https://vnexpress.net/rss/giao-duc.rss,Giáo dục,60
Tuổi Trẻ Giáo dục,https://tuoitre.vn/rss/giao-duc.rss,Giáo dục,60`;

export function SourceImport({ session }: { session: Session }) {
  const { data: catalog } = useApi<{ sectors?: { name: string }[]; packs: { id: string }[] }>(session, '/v1/admin/catalog');
  const { data: tenants } = useApi<{ data: { id: string; name: string; status: string }[] }>(session, '/v1/admin/tenants');
  const [text, setText] = useState('');
  const [fileName, setFileName] = useState<string | null>(null);
  const [sector, setSector] = useState('');
  const [attach, setAttach] = useState({ tenantId: '', packId: 'education' });
  const [preview, setPreview] = useState<Result | null>(null);
  const [picked, setPicked] = useState<Set<number>>(new Set());
  const [done, setDone] = useState<Result | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const body = (dryRun: boolean) => ({
    text, dryRun, defaultSector: sector || undefined,
    rows: dryRun ? undefined : [...picked],
    attach: attach.tenantId ? attach : undefined,
  });

  async function check() {
    setErr(null); setDone(null); setBusy(true);
    try {
      const r = await api<Result>(session, '/v1/admin/sources/import', { method: 'POST', body: body(true) });
      setPreview(r);
      // Default: everything that can be imported or attached.
      setPicked(new Set(r.rows.filter((x) => x.status === 'new' || (x.status === 'exists' && attach.tenantId)).map((x) => x.index)));
    } catch (e) { setErr((e as Error).message); setPreview(null); }
    setBusy(false);
  }
  async function commit() {
    setErr(null); setBusy(true);
    try {
      const r = await api<Result>(session, '/v1/admin/sources/import', { method: 'POST', body: body(false) });
      setDone(r); setPreview(null); setPicked(new Set());
    } catch (e) { setErr((e as Error).message); }
    setBusy(false);
  }
  async function readFile(f: File | undefined) {
    if (!f) return;
    if (f.size > 250_000) { setErr('File quá lớn (tối đa khoảng 250 KB, tương đương vài trăm nguồn).'); return; }
    setText(await f.text()); setFileName(f.name); setPreview(null); setDone(null);
  }
  const toggle = (i: number) => { const n = new Set(picked); n.has(i) ? n.delete(i) : n.add(i); setPicked(n); };
  const actionable = (x: Row) => x.status === 'new' || (x.status === 'exists' && !!attach.tenantId);
  const nNew = preview?.rows.filter((x) => picked.has(x.index) && x.status === 'new').length ?? 0;
  const nAttach = attach.tenantId ? preview?.rows.filter((x) => picked.has(x.index) && actionable(x)).length ?? 0 : 0;
  const tenantName = tenants?.data.find((t) => t.id === attach.tenantId)?.name;

  return (
    <>
      <p className="crumb"><a href="#/admin/sources">Nguồn</a></p>
      <PageHead title="Nhập nguồn từ file" />
      <p className="lede">Dán hoặc chọn file CSV (dòng đầu là tên cột) hoặc JSON xuất từ OIG. Cột bắt buộc: <code>url</code>. Cột tuỳ chọn: <code>tên</code>, <code>ngành</code>, <code>loại</code> (rss hoặc http), <code>chu kỳ</code> (phút), <code>selector</code>, <code>điều khoản</code>. Mỗi dòng được kiểm tra như khi thêm nguồn bằng tay; bạn xem trước rồi mới nhập.</p>

      {done && (
        <Notice>Đã thêm {done.created} nguồn mới{done.attached ? ` và gắn ${done.attached} nguồn cho ${tenantName ?? 'tenant'}` : ''}. Nguồn mới sẽ được thu thập trong vài phút. <a href="#/admin/sources">Về trang Nguồn</a></Notice>
      )}

      <div className="import-input">
        <label className="field"><span>Nội dung file</span>
          <textarea rows={8} spellCheck={false} value={text} placeholder={SAMPLE}
            onChange={(e) => { setText(e.target.value); setFileName(null); setPreview(null); }} /></label>
        <div className="import-side">
          <label className="field"><span>Hoặc chọn file</span><input type="file" accept=".csv,.json,.txt,text/csv,application/json" onChange={(e) => readFile(e.target.files?.[0])} /></label>
          {fileName && <p className="muted small">Đã đọc {fileName}.</p>}
          <label className="field"><span>Ngành mặc định</span><input list="imp-sectors" value={sector} maxLength={60} onChange={(e) => { setSector(e.target.value); setPreview(null); }} placeholder="Cho dòng không ghi ngành" />
            <SectorOptions id="imp-sectors" sectors={(catalog?.sectors ?? []).map((x) => x.name)} /></label>
          <label className="field"><span>Gắn luôn cho tenant (không bắt buộc)</span>
            <select value={attach.tenantId} onChange={(e) => { setAttach({ ...attach, tenantId: e.target.value }); setPreview(null); }}>
              <option value="">Không gắn</option>
              {tenants?.data.filter((t) => t.status === 'active').map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}
            </select></label>
          {attach.tenantId && (
            <label className="field"><span>Domain Pack</span>
              <select value={attach.packId} onChange={(e) => { setAttach({ ...attach, packId: e.target.value }); setPreview(null); }}>
                {catalog?.packs.map((p) => <option key={p.id} value={p.id}>{PACK_NAME[p.id] ?? p.id}</option>)}
              </select></label>
          )}
          <button className="btn btn-primary" disabled={!text.trim() || busy} onClick={check}>Xem trước</button>
        </div>
      </div>
      {err && <Notice kind="error">{err}</Notice>}

      {preview && (
        <section aria-labelledby="pv-h">
          <h2 id="pv-h">Xem trước</h2>
          <p>{preview.rows.length} dòng: <strong>{preview.counts.new}</strong> nguồn mới, {preview.counts.exists} đã có, {preview.counts.invalid} lỗi hoặc trùng.</p>
          <table className="rows">
            <thead><tr><th className="check"><span className="sr-only">Chọn</span></th><th>Nguồn</th><th>Ngành</th><th>Loại</th><th>Kết quả</th></tr></thead>
            <tbody>
              {preview.rows.map((x) => (
                <tr key={x.index} className={picked.has(x.index) ? 'picked' : ''}>
                  <td className="check"><input type="checkbox" aria-label={`Chọn dòng ${x.index + 1}`} disabled={!actionable(x)} checked={picked.has(x.index)} onChange={() => toggle(x.index)} /></td>
                  <td><span className="row-title">{x.draft.name ?? '(không tên)'}</span><span className="row-sub wrap-any">{x.draft.url ?? '–'}</span></td>
                  <td data-label="Ngành">{x.draft.sector ?? <span className="muted">Chưa phân ngành</span>}</td>
                  <td data-label="Loại">{x.draft.kind ?? '–'}</td>
                  <td data-label="Kết quả"><span className={`health health-${x.status === 'new' ? 'ok' : x.status === 'exists' ? 'idle' : 'bad'}`}>{STATUS[x.status]}</span>
                    {x.error && <span className="row-sub">{x.error}</span>}
                    {x.status === 'exists' && attach.tenantId && <span className="row-sub">Sẽ gắn cho {tenantName}</span>}</td>
                </tr>
              ))}
            </tbody>
          </table>
          <div className="actions">
            <button className="btn btn-primary" disabled={busy || (nNew === 0 && nAttach === 0)} onClick={commit}>
              {[nNew ? `Nhập ${nNew} nguồn` : '', nAttach ? `${nNew ? 'gắn' : 'Gắn'} ${nAttach} nguồn cho ${tenantName}` : ''].filter(Boolean).join(' và ')}
            </button>
          </div>
        </section>
      )}
    </>
  );
}
