import { useEffect, useState } from 'react';
import { api, type Provenance, type Session, type Signal, type SignalStatus } from '../api';
import { ago, hostOf, KIND_LABEL, PACK_LABEL, SENTIMENT_LABEL, STATUS_LABEL, TOPIC_LABEL, when } from '../format';
import { Loading, Notice } from '../ui';

export type SignalWithProvenance = Signal & { provenance: Provenance[] };

const isHttp = (u: string | null | undefined) => !!u && /^https?:\/\//i.test(u);
function Ext({ href, children }: { href: string | null | undefined; children: React.ReactNode }) {
  return isHttp(href) ? <a href={href!} target="_blank" rel="noopener noreferrer">{children}</a> : <>{children}</>;
}

export const topicLabel = (s: Pick<Signal, 'payload'>, t: string) =>
  (s.payload.topicLabels as Record<string, string> | undefined)?.[t] ?? TOPIC_LABEL[t] ?? t;
export const entityName = (s: Pick<Signal, 'payload'>) =>
  (s.payload.entityName ?? s.payload.schoolName ?? null) as string | null;
export const signalTitle = (s: Pick<Signal, 'payload' | 'label'>) => (typeof s.payload.title === 'string' ? s.payload.title : s.label);

function Hash({ value }: { value: string | null }) {
  const [copied, setCopied] = useState(false);
  if (!value) return <span>—</span>;
  return (
    <button type="button" className="hash" title={`sha256 ${value}`}
      onClick={() => navigator.clipboard?.writeText(value).then(() => { setCopied(true); setTimeout(() => setCopied(false), 1500); })}>
      sha256 {value.slice(0, 8)}…{value.slice(-4)}{copied ? ', đã chép' : ''}
    </button>
  );
}

/** One sighting as a chain of custody: source → post → fetch → policy. */
function Chain({ p, index, total }: { p: Provenance; index: number; total: number }) {
  const d = p.policy_decision;
  const steps: { k: string; body: React.ReactNode }[] = [
    { k: 'Nguồn', body: <><Ext href={p.source_url}>{p.source_name}</Ext> <span className="muted">{hostOf(p.source_url)}</span></> },
    { k: 'Bài đăng', body: <><Ext href={p.canonical_url}>{p.title || 'Không có tiêu đề'}</Ext><span className="tl-sub">Đăng {when(p.published_at)}{p.near_duplicate_of ? `, gần trùng một bài trước (lệch ${p.near_duplicate_distance} bit)` : ''}</span></> },
    { k: 'Thu thập', body: <><span>{when(p.fetched_at)}, HTTP {p.http_status}</span><span className="tl-sub"><Hash value={p.content_hash} /></span></> },
    // A decision may be absent on old records: say nothing rather than guess.
    { k: 'Chính sách', body: !d?.decision ? <span className="muted">Không có bản ghi</span>
      : <><span className={d.decision === 'allow' ? 'sent-pos' : 'sent-neg'}>{d.decision === 'allow' ? 'Cho phép' : 'Từ chối'}</span>{d.reason && <span className="tl-sub">{d.reason}</span>}</> },
  ];
  return (
    <li className="tl-group">
      {total > 1 && <p className="tl-head">Lần xuất hiện {index + 1}/{total}, OIG thấy {ago(p.seen_at)}</p>}
      <ol className="tl">
        {steps.map((s) => <li key={s.k}><span className="tl-k">{s.k}</span><span className="tl-v">{s.body}</span></li>)}
      </ol>
    </li>
  );
}

const MORE: { to: SignalStatus; label: string }[] = [
  { to: 'unverified', label: 'Đặt lại chưa xác minh' },
  { to: 'expired', label: 'Lưu trữ (hết hạn)' },
];

/**
 * Reading pane / detail body for one signal. `decide` is shared with the inbox so
 * keyboard shortcuts and buttons go through the same path.
 */
export function SignalReader({ session, id, decide, version = 0 }: {
  session: Session; id: string; version?: number;
  decide: (id: string, to: SignalStatus, note?: string) => Promise<void>;
}) {
  const [data, setData] = useState<SignalWithProvenance | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const [actErr, setActErr] = useState<string | null>(null);

  useEffect(() => {
    let live = true;
    setErr(null); setActErr(null); setNote('');
    api<SignalWithProvenance>(session, `/v1/signals/${id}`).then((d) => { if (live) setData(d); })
      .catch((e) => { if (live) { setData(null); setErr((e as Error).message === 'not found' ? 'Không tìm thấy signal này.' : (e as Error).message); } });
    return () => { live = false; };
  }, [id, version, session]);

  if (err) return <Notice kind="error">{err}</Notice>;
  if (!data || data.id !== id) return <Loading />;
  const p = data.payload;
  const topics = Array.isArray(p.topics) ? (p.topics as string[]) : [];
  const facts = Array.isArray(p.facts) ? (p.facts as { label: string; value: string; context?: string }[]) : [];
  const changes = p.changes as { added: string[]; removed: string[]; since?: string } | undefined;
  const ent = entityName(data);
  const referral = data.pack_id === 'referral';

  async function act(to: SignalStatus) {
    setBusy(true); setActErr(null);
    try { await decide(id, to, note.trim() || undefined); setNote(''); }
    catch (e) { setActErr((e as Error).message === "scope 'signals:write' required" ? 'Key này chỉ có quyền đọc.' : (e as Error).message); }
    finally { setBusy(false); }
  }

  return (
    <article className="reader" aria-labelledby="reader-title">
      <p className="reader-meta">
        {ent && <strong>{ent}</strong>}{ent && ', '}{topics.map((t) => topicLabel(data, t)).join(', ') || (PACK_LABEL[data.pack_id] ?? data.pack_id)}
        {typeof p.sourceName === 'string' && `, ${p.sourceName}`}, {ago(data.event_at ?? data.first_seen_at)}
        {p.sentiment === 'negative' && <span className="sent-neg">, {SENTIMENT_LABEL.negative}</span>}
        {p.sentiment === 'positive' && <span className="sent-pos">, {SENTIMENT_LABEL.positive}</span>}
      </p>
      <h1 id="reader-title" className="reader-title serif">{isHttp(data.label) && referral ? <Ext href={data.label}>{data.label}</Ext> : signalTitle(data)}</h1>
      {typeof p.summary === 'string' && <p className="reader-summary serif">{p.summary}</p>}
      {referral && <p className="muted">Mở link bằng trình duyệt để biết còn lượt hay không. OIG không tự kiểm tra, vì claude.ai trả về cùng một trang cho mọi mã.</p>}

      {facts.length > 0 && (
        <section aria-labelledby="facts-h">
          <h2 id="facts-h" className="reader-h">Dữ kiện</h2>
          <dl className="reader-facts">
            {facts.map((f, i) => [
              <dt key={`t${i}`}>{f.label}</dt>,
              <dd key={`d${i}`}><mark>{f.value}</mark>{f.context && f.context !== f.value && <span className="muted"> {f.context}</span>}</dd>,
            ])}
          </dl>
        </section>
      )}

      {changes && (changes.added.length > 0 || changes.removed.length > 0) && (
        <section aria-labelledby="ch-h">
          <h2 id="ch-h" className="reader-h">Thay đổi so với lần thu thập {changes.since ? when(changes.since) : 'trước'}</h2>
          <ul className="reader-diff">
            {changes.added.map((l, i) => <li key={`a${i}`} className="ins"><span aria-label="Thêm">+</span> {l}</li>)}
            {changes.removed.map((l, i) => <li key={`r${i}`} className="del"><span aria-label="Bỏ">−</span> {l}</li>)}
          </ul>
        </section>
      )}

      <div className="reader-actions">
        {data.status === 'unverified' ? (
          <>
            <button className="btn btn-primary" disabled={busy} onClick={() => act('verified')}>Xác nhận <kbd>V</kbd></button>
            <button className="btn" disabled={busy} onClick={() => act('rejected')}>Bác bỏ <kbd>R</kbd></button>
          </>
        ) : (
          <span className={`reader-status status-${data.status}`}>{STATUS_LABEL[data.status]}{data.status_changed_at ? `, ${ago(data.status_changed_at)}` : ''}{data.status_note ? `: ${data.status_note}` : ''}</span>
        )}
        <input aria-label="Ghi chú xác minh" value={note} onChange={(e) => setNote(e.target.value)} maxLength={1000}
          placeholder={referral ? 'Ghi chú, ví dụ: còn lượt lúc 9:40' : 'Ghi chú (không bắt buộc)'} />
        {MORE.filter((m) => m.to !== data.status).map((m) => (
          <button key={m.to} className="btn btn-quiet btn-small" disabled={busy} onClick={() => act(m.to)}>{m.label}</button>
        ))}
        {isHttp(p.documentUrl as string) && <a href={p.documentUrl as string} target="_blank" rel="noopener noreferrer">Mở bài gốc</a>}
      </div>
      {actErr && <p className="form-error" role="alert">{actErr}</p>}

      <section aria-labelledby="chain-h">
        <h2 id="chain-h" className="reader-h">Chuỗi bằng chứng</h2>
        <ol className="tl-groups">{data.provenance.map((pv, i) => <Chain key={pv.document_id} p={pv} index={i} total={data.provenance.length} />)}</ol>
        <p className="reader-foot">
          {typeof p.contentKind === 'string' && p.contentKind !== 'other' ? `${KIND_LABEL[p.contentKind] ?? p.contentKind}. ` : ''}
          Phân loại bằng {p.method === 'llm' ? 'AI' : 'quy tắc từ khoá'}. Phát hiện {when(data.first_seen_at)}, {data.occurrence_count} lần xuất hiện.
        </p>
      </section>
    </article>
  );
}
