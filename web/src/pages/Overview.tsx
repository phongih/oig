import { useState } from 'react';
import { api, type Session } from '../api';
import { ago, SENTIMENT_LABEL } from '../format';
import { useApi } from '../hooks';
import { Loading, Notice } from '../ui';

interface Briefing {
  days: number; generatedAt: string;
  headline: { text: string; mark?: boolean }[];
  counts: { new: number; pending: number; negative: number };
  queue: { id: string; title: string; summary: string | null; entity: string | null; sentiment: string | null; at: string; sourceName: string | null; documentUrl: string | null; topics: string[]; facts: { label: string; value: string }[] }[];
  entities: { id: string; name: string; packId: string; n: number; negative: number; topics: { id: string; label: string; n: number }[] }[];
  health: { sources: number; paused: number; lastFetchedAt: string | null; aiBudget: number; aiUsed: number };
}

const fmt = (n: number) => n.toLocaleString('vi-VN');
const dm = (d: Date) => d.toLocaleDateString('vi-VN', { day: 'numeric', month: 'numeric' });
export const signalsChanged = () => window.dispatchEvent(new Event('oig:signals-changed'));

export function Overview({ session }: { session: Session }) {
  const [days, setDays] = useState(7);
  const { data, error, loading, reload } = useApi<Briefing>(session, `/v1/briefing?days=${days}`);
  const [done, setDone] = useState<Record<string, 'verified' | 'rejected'>>({});
  const [err, setErr] = useState<string | null>(null);

  async function decide(id: string, status: 'verified' | 'rejected') {
    setErr(null);
    setDone((d) => ({ ...d, [id]: status }));
    try { await api(session, `/v1/signals/${id}`, { method: 'PATCH', body: { status } }); signalsChanged(); }
    catch (e) { setDone((d) => { const n = { ...d }; delete n[id]; return n; }); setErr((e as Error).message); }
  }

  if (loading && !data) return <Loading />;
  if (error || !data) return <Notice kind="error">{error ?? 'Không tải được bản tin'}</Notice>;
  const to = new Date(data.generatedAt), from = new Date(to.getTime() - (days - 1) * 86400_000);
  const queue = data.queue.filter((q) => !done[q.id]);
  const decided = Object.keys(done).length;
  const pending = Math.max(0, data.counts.pending - decided);
  const h = data.health;

  return (
    <div className="briefing">
      <div className="briefing-meta">
        <p>{days === 7 ? 'Tuần' : `${days} ngày`} từ {dm(from)} đến {to.toLocaleDateString('vi-VN')}, cập nhật {ago(data.generatedAt)}</p>
        <div className="period" role="group" aria-label="Khoảng thời gian">
          {[7, 30].map((d) => <button key={d} aria-pressed={days === d} onClick={() => { setDays(d); setDone({}); }}>{d} ngày</button>)}
        </div>
      </div>
      <h1 className="briefing-lead serif">{data.headline.map((s, i) => (s.mark ? <mark key={i}>{s.text}</mark> : <span key={i}>{s.text}</span>))}</h1>
      {err && <Notice kind="error">{err}</Notice>}

      <div className="briefing-cols">
        <section aria-labelledby="q-h" className="briefing-queue">
          <div className="section-head">
            <h2 id="q-h">Cần bạn xác minh</h2>
            {pending > 0 && <a href="#/signals?status=unverified">Mở hộp signal ({fmt(pending)})</a>}
          </div>
          {queue.length === 0 ? (
            <p className="empty-note">{decided ? 'Đã xử lý hết các signal quan trọng nhất. ' : 'Không có signal nào chờ xác minh. '}
              {pending > 0 ? <a href="#/signals?status=unverified">Xem {fmt(pending)} signal còn lại</a> : 'OIG sẽ báo ở đây khi có tin mới.'}</p>
          ) : queue.map((q) => (
            <article key={q.id} className="q-item">
              <p className="q-meta"><strong>{q.entity ?? 'Signal'}</strong>{q.topics.length ? `, ${q.topics.join(', ')}` : ''}{q.sourceName ? `, ${q.sourceName}` : ''}, {ago(q.at)}
                {q.sentiment === 'negative' && <span className="sent-neg"> {SENTIMENT_LABEL.negative}</span>}</p>
              <h3 className="serif"><a href={`#/signals?status=unverified&id=${q.id}`}>{q.title}</a></h3>
              {q.summary && <p className="q-summary">{q.summary}</p>}
              <div className="q-actions">
                {q.facts.map((f) => <span key={f.label + f.value} className="q-fact">{f.label} <mark>{f.value}</mark></span>)}
                <span className="q-spacer" />
                <button className="btn btn-primary" onClick={() => decide(q.id, 'verified')}>Xác nhận</button>
                <button className="btn" onClick={() => decide(q.id, 'rejected')}>Bác bỏ</button>
              </div>
            </article>
          ))}
          {decided > 0 && queue.length > 0 && <p className="muted small">Đã xử lý {decided} signal trong phiên này.</p>}
        </section>

        <aside className="briefing-side">
          <section aria-labelledby="e-h">
            <div className="section-head"><h2 id="e-h">Theo đối tượng</h2></div>
            {data.entities.length === 0 ? <p className="empty-note">Chưa có tin nào gắn với đối tượng theo dõi trong khoảng này.</p> : (
              <ul className="ent-list">
                {data.entities.map((e) => (
                  <li key={`${e.packId}:${e.id}`}>
                    <a href={`#/signals?school=${encodeURIComponent(e.id)}`}>
                      <span className="ent-name">{e.name}</span><span className="ent-n">{e.n}</span>
                      <span className="ent-topics">{e.topics.slice(0, 3).map((t) => `${t.label} ${t.n}`).join(', ')}
                        {e.negative > 0 && <span className="sent-neg"> ({e.negative} tiêu cực)</span>}</span>
                    </a>
                  </li>
                ))}
              </ul>
            )}
            <a className="small" href="#/market">Mở ma trận đối tượng × chủ đề</a>
          </section>

          <section aria-labelledby="h-h" className="health-card">
            <h2 id="h-h">Tình trạng theo dõi</h2>
            <p><span className={`dot ${h.sources && !h.paused ? 'dot-ok' : 'dot-warn'}`} aria-hidden="true" />
              {h.sources ? `${fmt(h.sources - h.paused)} nguồn đang thu thập` : 'Chưa có nguồn nào'}{h.paused ? `, ${h.paused} tạm dừng` : ''}</p>
            <p className="muted">Lần thu thập gần nhất {ago(h.lastFetchedAt)}</p>
            {h.aiBudget > 0 ? (
              <>
                <p>AI tháng này: {fmt(h.aiUsed)} / {fmt(h.aiBudget)} token</p>
                <div className="meter-bar" aria-hidden="true"><span style={{ width: `${Math.min(100, (h.aiUsed / h.aiBudget) * 100)}%` }} /></div>
                {h.aiUsed >= h.aiBudget && <p className="small sent-neg">Đã hết ngân sách AI tháng này; tin mới được phân loại bằng quy tắc.</p>}
              </>
            ) : <p className="muted">AI đang tắt: tin được phân loại bằng quy tắc từ khoá.</p>}
            <button className="btn btn-quiet btn-small" onClick={reload}>Tải lại</button>
          </section>
        </aside>
      </div>
    </div>
  );
}
