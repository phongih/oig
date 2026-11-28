import { useState } from 'react';
import { api, type Provenance, type Session, type Signal, type SignalStatus } from '../api';
import { ago, hostOf, PACK_LABEL, STATUS_LABEL, when } from '../format';
import { useApi } from '../hooks';
import { Loading, Notice, Status } from '../ui';

const isHttp = (u: string | null | undefined) => !!u && /^https?:\/\//i.test(u);

function Ext({ href, children }: { href: string | null | undefined; children: React.ReactNode }) {
  return isHttp(href) ? <a href={href!} target="_blank" rel="noopener noreferrer">{children}</a> : <>{children}</>;
}

function Hash({ value }: { value: string | null }) {
  const [copied, setCopied] = useState(false);
  if (!value) return <span className="muted">—</span>;
  return (
    <button type="button" className="hash" title={value}
      onClick={() => navigator.clipboard?.writeText(value).then(() => { setCopied(true); setTimeout(() => setCopied(false), 1500); })}>
      {value.slice(0, 12)}…{value.slice(-6)} <span className="muted small">{copied ? 'Đã chép' : 'Chép'}</span>
    </button>
  );
}

/** The chain of custody for one sighting: source → post → fetch → policy. */
function Chain({ p, index, total }: { p: Provenance; index: number; total: number }) {
  const d = p.policy_decision;
  return (
    <li className="chain">
      <div className="chain-head">
        <span>Lần xuất hiện {index + 1} / {total}</span>
        <span className="muted">OIG thấy {ago(p.seen_at)}</span>
      </div>
      {p.context && <blockquote className="chain-quote">{p.context}</blockquote>}
      <ol className="links">
        <li>
          <span className="link-kind">Nguồn</span>
          <div><Ext href={p.source_url}>{p.source_name}</Ext><span className="muted small"> {hostOf(p.source_url)}</span></div>
        </li>
        <li>
          <span className="link-kind">Bài đăng</span>
          <div>
            <Ext href={p.canonical_url}>{p.title || 'Không có tiêu đề'}</Ext>
            <div className="muted small">
              Đăng {when(p.published_at)}{p.language && p.language !== 'und' ? `, ngôn ngữ ${p.language}` : ''}
              {p.near_duplicate_of && `, gần trùng với một bài trước (lệch ${p.near_duplicate_distance} bit)`}
            </div>
          </div>
        </li>
        <li>
          <span className="link-kind">Thu thập</span>
          <div>
            <span>HTTP {p.http_status}, lúc {when(p.fetched_at)}</span>
            <div className="muted small">{p.adapter} {p.adapter_version}, nội dung gốc: <Hash value={p.content_hash} /></div>
          </div>
        </li>
        <li>
          <span className="link-kind">Policy</span>
          <div>
            <span className={d.decision === 'allow' ? 'ok' : 'bad'}>{d.decision === 'allow' ? 'Cho phép' : 'Từ chối'}</span>
            <span className="muted small"> {d.reason}, {when(d.evaluatedAt)}</span>
          </div>
        </li>
      </ol>
    </li>
  );
}

const ACTIONS: { to: SignalStatus; label: string; tone?: string }[] = [
  { to: 'verified', label: 'Xác minh', tone: 'primary' },
  { to: 'rejected', label: 'Từ chối' },
  { to: 'expired', label: 'Đánh dấu hết hạn' },
  { to: 'unverified', label: 'Đặt lại chưa xác minh' },
];

export function SignalDetail({ session, id }: { session: Session; id: string }) {
  const { data, error, loading, reload } = useApi<Signal & { provenance: Provenance[] }>(session, `/v1/signals/${id}`);
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState<string | null>(null);
  const [actErr, setActErr] = useState<string | null>(null);

  if (loading && !data) return <Loading />;
  if (error) return <Notice kind="error">{error === 'not found' ? 'Không tìm thấy signal này, hoặc nó thuộc tenant khác.' : error}</Notice>;
  if (!data) return null;

  async function setStatus(to: SignalStatus) {
    setBusy(true); setActErr(null); setDone(null);
    try {
      await api(session, `/v1/signals/${id}`, { method: 'PATCH', body: { status: to, note: note.trim() || undefined } });
      setDone(`Đã chuyển sang “${STATUS_LABEL[to]}”.`);
      setNote('');
      reload();
    } catch (e) {
      setActErr((e as Error).message === "scope 'signals:write' required" ? 'Key này chỉ có quyền đọc.' : (e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <p className="crumb"><a href="#/signals">Signal</a></p>
      <header className="detail-head">
        <h1 className="detail-title"><Ext href={data.label}>{data.label}</Ext></h1>
        <div className="detail-meta">
          <Status value={data.status} />
          <span>{PACK_LABEL[data.pack_id] ?? data.pack_id}</span>
          <span>Đăng sớm nhất {ago(data.event_at)}</span>
          <span>Phát hiện {ago(data.first_seen_at)}</span>
          <span>{data.occurrence_count} lần xuất hiện</span>
        </div>
        {data.status_note && <p className="muted">Ghi chú: {data.status_note}</p>}
      </header>

      <section className="verify" aria-labelledby="verify-h">
        <h2 id="verify-h">Xác minh</h2>
        {data.pack_id === 'referral' && (
          <p className="muted">Mở link bằng trình duyệt để biết còn lượt hay không. OIG không tự kiểm tra, vì claude.ai trả về cùng một trang cho mã còn dùng được, mã hết lượt và mã sai.</p>
        )}
        <label className="field">
          <span>Ghi chú (không bắt buộc)</span>
          <input value={note} onChange={(e) => setNote(e.target.value)} maxLength={1000} placeholder="Ví dụ: còn lượt lúc 9:40" />
        </label>
        <div className="actions">
          {ACTIONS.filter((a) => a.to !== data.status).map((a) => (
            <button key={a.to} className={`btn ${a.tone === 'primary' ? 'btn-primary' : ''}`} disabled={busy} onClick={() => setStatus(a.to)}>{a.label}</button>
          ))}
        </div>
        {done && <p className="form-ok" role="status">{done}</p>}
        {actErr && <p className="form-error" role="alert">{actErr}</p>}
      </section>

      <section aria-labelledby="chain-h">
        <h2 id="chain-h">Chuỗi bằng chứng</h2>
        <p className="muted">Mỗi nơi signal xuất hiện, từ nguồn đến bản ghi thu thập và quyết định của policy.</p>
        <ol className="chains">
          {data.provenance.map((p, i) => <Chain key={`${p.document_id}`} p={p} index={i} total={data.provenance.length} />)}
        </ol>
      </section>
    </>
  );
}
