import { useState } from 'react';
import { api, type Provenance, type Session, type Signal, type SignalStatus } from '../api';
import { ago, hostOf, KIND_LABEL, PACK_LABEL, SENTIMENT_LABEL, STATUS_LABEL, TOPIC_LABEL, when } from '../format';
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

function Analysis({ payload }: { payload: Record<string, unknown> }) {
  const topics = Array.isArray(payload.topics) ? (payload.topics as string[]) : [];
  const facts = Array.isArray(payload.facts) ? (payload.facts as { label: string; value: string; context?: string }[]) : [];
  const changes = payload.changes as { added: string[]; removed: string[]; since?: string } | undefined;
  return (
    <section className="analysis" aria-labelledby="an-h">
      <h2 id="an-h">Nội dung</h2>
      <p className="analysis-summary">{String(payload.summary)}</p>
      <dl className="kv">
        {topics.length > 0 && <><dt>Chủ đề</dt><dd>{topics.map((t) => (payload.topicLabels as Record<string, string> | undefined)?.[t] ?? TOPIC_LABEL[t] ?? t).join(', ')}</dd></>}
        {typeof payload.sentiment === 'string' && <><dt>Sắc thái</dt><dd className={payload.sentiment === 'negative' ? 'bad' : payload.sentiment === 'positive' ? 'ok' : ''}>{SENTIMENT_LABEL[payload.sentiment] ?? payload.sentiment}</dd></>}
        {typeof payload.contentKind === 'string' && payload.contentKind !== 'other' && <><dt>Loại nội dung</dt><dd>{KIND_LABEL[payload.contentKind] ?? payload.contentKind}</dd></>}
        <dt>Phân loại bằng</dt><dd>{payload.method === 'llm' ? 'AI' : 'Quy tắc từ khoá (AI chưa bật hoặc hết ngân sách)'}</dd>
      </dl>
      {facts.length > 0 && (
        <table className="rows compact facts">
          <thead><tr><th>Dữ kiện</th><th>Giá trị</th></tr></thead>
          <tbody>{facts.map((f, i) => <tr key={i}><td>{f.label}</td><td className="wrap"><strong>{f.value}</strong>{f.context && f.context !== f.value && <span className="row-sub">{f.context}</span>}</td></tr>)}</tbody>
        </table>
      )}
      {changes && (changes.added.length > 0 || changes.removed.length > 0) && (
        <div className="changes">
          <p className="small muted">Thay đổi so với phiên bản {changes.since ? when(changes.since) : 'trước'}:</p>
          <ul>
            {changes.removed.map((l, i) => <li key={`r${i}`} className="del"><span aria-label="Bỏ">−</span> {l}</li>)}
            {changes.added.map((l, i) => <li key={`a${i}`} className="ins"><span aria-label="Thêm">+</span> {l}</li>)}
          </ul>
        </div>
      )}
    </section>
  );
}

const ACTIONS: { to: SignalStatus; label: string; other: string; tone?: string }[] = [
  { to: 'verified', label: 'Xác minh', other: 'Đã xử lý', tone: 'primary' },
  { to: 'rejected', label: 'Từ chối', other: 'Không liên quan' },
  { to: 'expired', label: 'Đánh dấu hết hạn', other: 'Lưu trữ' },
  { to: 'unverified', label: 'Đặt lại chưa xác minh', other: 'Đánh dấu chưa xem' },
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
        <h1 className="detail-title">{isHttp(data.label) ? <Ext href={data.label}>{data.label}</Ext> : data.label}</h1>
        <div className="detail-meta">
          <Status value={data.status} />
          <span>{PACK_LABEL[data.pack_id] ?? data.pack_id}</span>
          <span>Đăng sớm nhất {ago(data.event_at)}</span>
          <span>Phát hiện {ago(data.first_seen_at)}</span>
          <span>{data.occurrence_count} lần xuất hiện</span>
        </div>
        {data.status_note && <p className="muted">Ghi chú: {data.status_note}</p>}
      </header>

      {typeof data.payload.summary === 'string' && <Analysis payload={data.payload} />}

      <section className="verify" aria-labelledby="verify-h">
        <h2 id="verify-h">{data.pack_id === 'referral' ? 'Xác minh' : 'Xử lý'}</h2>
        {data.pack_id === 'referral' && (
          <p className="muted">Mở link bằng trình duyệt để biết còn lượt hay không. OIG không tự kiểm tra, vì claude.ai trả về cùng một trang cho mã còn dùng được, mã hết lượt và mã sai.</p>
        )}
        <label className="field">
          <span>Ghi chú (không bắt buộc)</span>
          <input value={note} onChange={(e) => setNote(e.target.value)} maxLength={1000} placeholder={data.pack_id === 'referral' ? 'Ví dụ: còn lượt lúc 9:40' : 'Ví dụ: đã báo ban tuyển sinh'} />
        </label>
        <div className="actions">
          {ACTIONS.filter((a) => a.to !== data.status).map((a) => (
            <button key={a.to} className={`btn ${a.tone === 'primary' ? 'btn-primary' : ''}`} disabled={busy} onClick={() => setStatus(a.to)}>{data.pack_id === 'referral' ? a.label : a.other}</button>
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
