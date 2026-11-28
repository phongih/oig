import { useState } from 'react';
import { api, downloadFile, type ApiError, type Session } from '../api';
import { ago, rememberPackNames, when } from '../format';
import { useApi } from '../hooks';
import { go } from '../router';
import { Loading, Notice, PageHead } from '../ui';
import { confirmDialog } from '../dialog';

interface PackRow {
  id: string; name: string; version: string; description: string; kind: 'builtin' | 'declarative'; status: 'draft' | 'active' | 'disabled';
  sector?: string | null; topics?: number; entities?: number; updated_at?: string; tenants: number; subscriptions: number; signals: number;
}
const STATUS: Record<PackRow['status'], { text: string; tone: string }> = {
  active: { text: 'Đang bật', tone: 'ok' }, draft: { text: 'Bản nháp', tone: 'warn' }, disabled: { text: 'Đã tắt', tone: 'idle' },
};
const pct = (v: number | null | undefined) => (v == null ? '–' : `${Math.round(v * 100)}%`);

// ── List ────────────────────────────────────────────────────

export function PackList({ session }: { session: Session }) {
  const { data, error, loading, reload } = useApi<{ data: PackRow[] }>(session, '/v1/admin/packs');
  if (loading && !data) return <Loading />;
  if (error) return <Notice kind="error">{error}</Notice>;
  return (
    <>
      <PageHead title="Domain Pack">
        <button className="btn" onClick={reload}>Tải lại</button>
        <a className="btn btn-primary" href="#/admin/packs/import">Nhập Pack</a>
      </PageHead>
      <p className="lede">Mỗi Pack phân tích một lĩnh vực: chủ đề, đối tượng theo dõi, cách tóm tắt. Pack có sẵn là code của OIG; Pack nhập từ file là dữ liệu, được bộ máy chung thực thi, nên thêm ngành mới không cần sửa OIG.</p>
      <table className="rows">
        <thead><tr><th>Pack</th><th>Trạng thái</th><th className="num">Tenant</th><th className="num">Nguồn gắn</th><th className="num">Signal</th><th>Cập nhật</th></tr></thead>
        <tbody>
          {data?.data.map((p) => (
            <tr key={p.id}>
              <td><a className="row-title" href={`#/admin/packs/${p.id}`}>{p.name}</a>
                <span className="row-sub">{p.id} {p.version}, {p.kind === 'builtin' ? 'có sẵn' : `nhập từ file${p.topics ? `, ${p.topics} chủ đề` : ''}${p.entities ? `, ${p.entities} đối tượng` : ''}`}</span></td>
              <td data-label="Trạng thái"><span className={`health health-${STATUS[p.status].tone}`}>{STATUS[p.status].text}</span></td>
              <td data-label="Tenant" className="num">{p.tenants}</td>
              <td data-label="Nguồn gắn" className="num">{p.subscriptions}</td>
              <td data-label="Signal" className="num">{p.signals}</td>
              <td data-label="Cập nhật">{p.updated_at ? ago(p.updated_at) : <span className="muted">–</span>}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </>
  );
}

// ── Import ──────────────────────────────────────────────────

interface Preview {
  pack: {
    id: string; name: string; version: string; description: string; sector: string | null; entityLabel: string; entities: string[];
    topics: { id: string; label: string; keywords: number }[]; llm: boolean; privacy: { skipIfContactInfo: boolean }; evalItems: number;
    current: { version: string; status: string } | null; nextStatus: string; warnings: string[]; status?: string;
  };
  sources: { index: number; status: string; error?: string; draft: { name?: string; url?: string } }[];
  sourcesCreated?: number; evalSetId?: string | null;
}

export function PackImport({ session }: { session: Session }) {
  const [text, setText] = useState('');
  const [opts, setOpts] = useState({ importSources: true, createEvalSet: true, keepActive: false });
  const [preview, setPreview] = useState<Preview | null>(null);
  const [issues, setIssues] = useState<{ path: string; message: string }[] | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function send(dryRun: boolean) {
    setErr(null); setIssues(null); setBusy(true);
    try {
      const r = await api<Preview>(session, '/v1/admin/packs/import', { method: 'POST', body: { text, dryRun, ...opts } });
      if (dryRun) setPreview(r);
      else {
        rememberPackNames([{ id: r.pack.id, name: r.pack.name }]);
        go(`/admin/packs/${r.pack.id}?imported=1${r.evalSetId ? `&eval=${r.evalSetId}` : ''}`);
      }
    } catch (e) {
      setPreview(null);
      setIssues((e as ApiError).body?.issues ?? null);
      setErr((e as Error).message);
    }
    setBusy(false);
  }
  async function readFile(f?: File) {
    if (!f) return;
    if (f.size > 250_000) { setErr('File quá lớn (tối đa khoảng 250 KB).'); return; }
    setText(await f.text()); setPreview(null); setIssues(null); setErr(null);
  }

  const p = preview?.pack;
  const upgrade = !!p?.current;
  return (
    <>
      <p className="crumb"><a href="#/admin/packs">Domain Pack</a></p>
      <PageHead title="Nhập Pack từ file" />
      <p className="lede">File JSON định dạng <code>oig.pack/v1</code>: chủ đề và từ khoá, đối tượng theo dõi, hướng dẫn cho AI, nguồn mẫu và tin mẫu có nhãn. File chỉ chứa dữ liệu; OIG không chạy code hay biểu thức tự do nào từ file. Pack mới vào trạng thái nháp: chạy bộ đánh giá được, nhưng chưa gắn cho tenant được cho tới khi bạn bật.</p>
      <div className="import-input">
        <label className="field"><span>Nội dung file</span>
          <textarea rows={10} spellCheck={false} value={text} onChange={(e) => { setText(e.target.value); setPreview(null); }} placeholder='{ "format": "oig.pack/v1", "id": "real-estate", … }' /></label>
        <div className="import-side">
          <label className="field"><span>Hoặc chọn file</span><input type="file" accept=".json,application/json" onChange={(e) => readFile(e.target.files?.[0])} /></label>
          <label className="check-line"><input type="checkbox" checked={opts.importSources} onChange={(e) => setOpts({ ...opts, importSources: e.target.checked })} /> Nhập nguồn mẫu của Pack</label>
          <label className="check-line"><input type="checkbox" checked={opts.createEvalSet} onChange={(e) => setOpts({ ...opts, createEvalSet: e.target.checked })} /> Tạo bộ đánh giá từ tin mẫu</label>
          <button className="btn btn-primary" disabled={!text.trim() || busy} onClick={() => send(true)}>Kiểm tra</button>
        </div>
      </div>
      {err && <Notice kind="error">{err}</Notice>}
      {issues && issues.length > 0 && (
        <ul className="issues">{issues.map((i, k) => <li key={k}><code>{i.path || '(gốc)'}</code> {i.message}</li>)}</ul>
      )}

      {p && preview && (
        <section aria-labelledby="pp-h" className="pack-preview">
          <h2 id="pp-h">{p.name} <span className="muted">{p.id} {p.version}</span></h2>
          {p.description && <p>{p.description}</p>}
          {upgrade && (
            <Notice>Nâng cấp từ phiên bản {p.current!.version} ({STATUS[p.current!.status as PackRow['status']]?.text.toLowerCase()}).
              {p.current!.status === 'active' && <> Mặc định Pack về trạng thái nháp để bạn chạy lại bộ đánh giá trước khi bật lại; trong lúc đó tenant không nhận signal mới từ Pack này.
                <label className="check-line"><input type="checkbox" checked={opts.keepActive} onChange={(e) => setOpts({ ...opts, keepActive: e.target.checked })} /> Giữ trạng thái bật (áp dụng ngay cho tenant)</label></>}
            </Notice>
          )}
          <dl className="facts">
            <dt>Chủ đề</dt><dd>{p.topics.map((t) => `${t.label} (${t.keywords} từ khoá)`).join('; ')}</dd>
            <dt>{p.entityLabel}</dt><dd>{p.entities.length ? p.entities.join(', ') : <span className="muted">Chưa có; tenant tự thêm</span>}</dd>
            <dt>Ngành</dt><dd>{p.sector ?? <span className="muted">Không ghi</span>}</dd>
            <dt>AI</dt><dd>{p.llm ? 'Bật (dùng ngân sách AI của tenant, có quy tắc dự phòng)' : 'Tắt, chỉ dùng quy tắc từ khoá'}</dd>
            <dt>Riêng tư</dt><dd>{p.privacy.skipIfContactInfo ? 'Bỏ qua tin có số điện thoại hoặc email (tin rao, môi giới)' : 'Thông tin liên hệ được che trong kết quả'}</dd>
            <dt>Tin mẫu có nhãn</dt><dd>{p.evalItems}</dd>
          </dl>
          {p.warnings.length > 0 && (
            <div className="warnings"><h3>Lưu ý</h3><ul>{p.warnings.map((w) => <li key={w}>{w}</li>)}</ul></div>
          )}
          {preview.sources.length > 0 && (
            <>
              <h3>Nguồn mẫu</h3>
              <ul className="plain-list">
                {preview.sources.map((s) => (
                  <li key={s.index}><span className={`health health-${s.status === 'new' ? 'ok' : s.status === 'exists' ? 'idle' : 'bad'}`}>{s.status === 'new' ? 'Sẽ thêm' : s.status === 'exists' ? 'Đã có' : 'Lỗi'}</span> {s.draft.name ?? s.draft.url}{s.error && <span className="row-sub">{s.error}</span>}</li>
                ))}
              </ul>
            </>
          )}
          <div className="actions">
            <button className="btn btn-primary" disabled={busy} onClick={() => send(false)}>{upgrade ? `Nâng cấp lên ${p.version}` : 'Nhập Pack (bản nháp)'}</button>
          </div>
        </section>
      )}
    </>
  );
}

// ── Detail ──────────────────────────────────────────────────

interface Detail {
  kind: 'builtin' | 'declarative'; id: string; name?: string; version: string; status: PackRow['status']; description?: string;
  manifest?: {
    name: string; description: string; sector?: string; entityLabel: string;
    entities: { name: string; domains: string[]; aliases: string[] }[];
    topics: { id: string; label: string; keywords: string[]; hint?: string }[];
    market: { name: string; keywords: string[]; topics: string[] };
    relevance: { requireAny: string[]; exclude: string[] };
    llm: { enabled: boolean; instructions: string; importance: string };
    privacy: { skipIfContactInfo: boolean };
  };
  topics?: { id: string; label: string }[];
  history?: { id: number; version: string; imported_at: string }[];
  evalSets?: { id: string; name: string; items: number; last_metrics: { relevance: { f1: number | null }; entity: { accuracy: number | null }; topics: { micro: { f1: number | null } } } | null }[];
  usage?: { tenants: string; subscriptions: string; signals: string } | null;
  warnings?: string[];
  updated_at?: string;
}

export function PackDetail({ session, id, route }: { session: Session; id: string; route: string }) {
  const { data, error, loading, reload } = useApi<Detail>(session, `/v1/admin/packs/${id}`);
  const [msg, setMsg] = useState<{ kind: 'info' | 'error'; text: string } | null>(
    route.includes('imported=1') ? { kind: 'info', text: 'Đã nhập Pack ở trạng thái nháp. Chạy bộ đánh giá, rồi bật khi điểm đạt yêu cầu.' } : null);

  async function setStatus(status: 'active' | 'disabled' | 'draft') {
    const users = Number(data?.usage?.tenants ?? 0);
    if (status !== 'active' && users > 0 && !(await confirmDialog({ title: `Tắt Pack “${name}”?`, tone: 'danger', confirmLabel: 'Tắt Pack',
      body: <p>{users} tenant đang dùng Pack này. Các nguồn gắn với Pack sẽ ngừng tạo signal mới; signal cũ vẫn được giữ.</p> }))) return;
    try {
      await api(session, `/v1/admin/packs/${id}/status`, { method: 'POST', body: { status } });
      setMsg({ kind: 'info', text: status === 'active' ? 'Đã bật. Pack xuất hiện khi gắn nguồn cho tenant; worker nhận trong vòng 1 phút.' : status === 'disabled' ? 'Đã tắt.' : 'Đã chuyển về nháp.' });
      reload();
    } catch (e) { setMsg({ kind: 'error', text: (e as Error).message }); }
  }
  async function exportPack() {
    try { await downloadFile(session, `/v1/admin/packs/${id}/export`, `oig-pack-${id}-${data?.version}.json`); }
    catch (e) { setMsg({ kind: 'error', text: (e as Error).message }); }
  }

  if (loading && !data) return <Loading />;
  if (error || !data) return <Notice kind="error">{error ?? 'Không tải được'}</Notice>;
  const m = data.manifest;
  const name = m?.name ?? data.name ?? id;
  const evalParam = route.match(/eval=([0-9a-f-]{36})/)?.[1];

  return (
    <>
      <p className="crumb"><a href="#/admin/packs">Domain Pack</a></p>
      <header className="detail-head">
        <h1 className="detail-title">{name}</h1>
        <div className="detail-meta">
          <span className={STATUS[data.status].tone === 'ok' ? 'ok' : 'muted'}>{STATUS[data.status].text}</span>
          <span>{id} {data.version}</span>
          <span>{data.kind === 'builtin' ? 'Pack có sẵn' : 'Nhập từ file'}</span>
          {data.usage && <span>{data.usage.tenants} tenant, {data.usage.signals} signal</span>}
          {data.updated_at && <span>Cập nhật {ago(data.updated_at)}</span>}
        </div>
        {(m?.description ?? data.description) && <p className="muted">{m?.description ?? data.description}</p>}
      </header>
      {msg && <Notice kind={msg.kind}>{msg.text}</Notice>}

      {data.kind === 'declarative' && (
        <div className="actions">
          {data.status !== 'active' && <button className="btn btn-primary" onClick={() => setStatus('active')}>Bật cho tenant</button>}
          {data.status === 'active' && <button className="btn" onClick={() => setStatus('disabled')}>Tắt</button>}
          {data.status === 'disabled' && <button className="btn btn-quiet" onClick={() => setStatus('draft')}>Chuyển về nháp</button>}
          <button className="btn" onClick={exportPack}>Xuất file</button>
          <a className="btn btn-quiet" href="#/admin/packs/import">Nâng cấp từ file</a>
        </div>
      )}

      {data.kind === 'declarative' && (
        <section aria-labelledby="ev-h">
          <h2 id="ev-h">Chất lượng</h2>
          {data.evalSets?.length ? (
            <table className="rows compact">
              <thead><tr><th>Bộ đánh giá</th><th className="num">Tin</th><th className="num">Liên quan F1</th><th className="num">Đúng đối tượng</th><th className="num">Chủ đề F1</th></tr></thead>
              <tbody>{data.evalSets.map((s) => (
                <tr key={s.id} className={s.id === evalParam ? 'picked' : ''}>
                  <td><a href={`#/admin/eval/${s.id}`}>{s.name}</a></td>
                  <td data-label="Tin" className="num">{s.items}</td>
                  <td data-label="Liên quan F1" className="num">{pct(s.last_metrics?.relevance.f1)}</td>
                  <td data-label="Đúng đối tượng" className="num">{pct(s.last_metrics?.entity.accuracy)}</td>
                  <td data-label="Chủ đề F1" className="num">{pct(s.last_metrics?.topics.micro.f1)}</td>
                </tr>
              ))}</tbody>
            </table>
          ) : <p className="muted">Chưa có bộ đánh giá. <a href="#/admin/eval">Tạo bộ đánh giá</a> cho Pack này trước khi bật cho tenant.</p>}
        </section>
      )}

      {data.warnings && data.warnings.length > 0 && (
        <div className="warnings"><h3>Lưu ý</h3><ul>{data.warnings.map((w) => <li key={w}>{w}</li>)}</ul></div>
      )}

      {m && (
        <>
          <section aria-labelledby="tp-h">
            <h2 id="tp-h">Chủ đề và từ khoá</h2>
            <table className="rows compact">
              <thead><tr><th>Chủ đề</th><th>Từ khoá</th></tr></thead>
              <tbody>{m.topics.map((t) => (
                <tr key={t.id}><td><span className="row-title">{t.label}</span><span className="row-sub">{t.id}{t.hint ? `. ${t.hint}` : ''}</span></td>
                  <td data-label="Từ khoá" className="keywords">{t.keywords.join(', ')}</td></tr>
              ))}</tbody>
            </table>
          </section>
          <section aria-labelledby="en-h">
            <h2 id="en-h">{m.entityLabel}</h2>
            {m.entities.length ? (
              <ul className="plain-list">{m.entities.map((e) => (
                <li key={e.name}><strong>{e.name}</strong>{e.domains.length ? `, ${e.domains.join(', ')}` : ''}{e.aliases.length ? <span className="muted"> (còn gọi: {e.aliases.join(', ')})</span> : ''}</li>
              ))}</ul>
            ) : <p className="muted">Pack không có danh sách sẵn; mỗi tenant tự khai báo trong phần cấu hình Pack.</p>}
            <p className="muted small">Mỗi tenant có thể thêm đối tượng riêng ở trang tenant, mục cấu hình Pack.</p>
          </section>
          <section aria-labelledby="rl-h">
            <h2 id="rl-h">Lọc và phân tích</h2>
            <dl className="facts">
              <dt>Bắt buộc có một trong</dt><dd className="keywords">{m.relevance.requireAny.join(', ') || <span className="muted">Không</span>}</dd>
              <dt>Loại bỏ nếu có</dt><dd className="keywords">{m.relevance.exclude.join(', ') || <span className="muted">Không</span>}</dd>
              <dt>{m.market.name}</dt><dd className="keywords">{m.market.keywords.join(', ') || <span className="muted">Chỉ khi tin nhắc nhiều đối tượng</span>}</dd>
              <dt>Riêng tư</dt><dd>{m.privacy.skipIfContactInfo ? 'Bỏ qua tin có số điện thoại hoặc email' : 'Che số điện thoại và email trong kết quả'}</dd>
              <dt>AI</dt><dd>{m.llm.enabled ? <span className="pre-wrap">{m.llm.instructions || 'Bật, không có hướng dẫn riêng'}</span> : 'Tắt'}</dd>
              {m.llm.enabled && m.llm.importance && <><dt>Mức quan trọng</dt><dd>{m.llm.importance}</dd></>}
            </dl>
          </section>
          {data.history && data.history.length > 0 && (
            <section aria-labelledby="hs-h">
              <h2 id="hs-h">Lịch sử phiên bản</h2>
              <ul className="plain-list">{data.history.map((h) => <li key={h.id}>{h.version}, nhập {when(h.imported_at)}</li>)}</ul>
            </section>
          )}
        </>
      )}
      {data.kind === 'builtin' && data.topics && data.topics.length > 0 && (
        <section><h2>Chủ đề</h2><p>{data.topics.map((t) => t.label).join(', ')}</p>
          <p className="muted small">Pack có sẵn là code của OIG; thay đổi qua phát triển và triển khai.</p></section>
      )}
    </>
  );
}
