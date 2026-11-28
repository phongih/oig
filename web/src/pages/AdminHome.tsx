import type { Session } from '../api';
import { useApi } from '../hooks';
import { Loading, Notice } from '../ui';

interface Home {
  activity: { documents: number; signals: number; fetches: number; denied: number };
  sources: { total: number; health: Record<'ok' | 'new' | 'paused' | 'config' | 'blocked' | 'http', number>; failing: { id: string; name: string; problem: string; reason: string | null; subscribers: number }[] };
  tenants: { id: string; name: string; slug: string; status: string; signals: number; subscriptions: number; ready: number; checks: number; open: { id: string; title: string; status: string }[]; ai: { budget: number; used: number; share: number | null } }[];
  packs: { drafts: { id: string; name: string }[]; unscored: { id: string; name: string }[] };
  todo: { tone: 'bad' | 'warn' | 'info'; text: string; href: string }[];
  suggestions?: { pending: number };
}

const fmt = (n: number) => n.toLocaleString('vi-VN');
const HEALTH: { k: keyof Home['sources']['health']; label: string; tone: string }[] = [
  { k: 'ok', label: 'Hoạt động', tone: 'ok' }, { k: 'new', label: 'Chưa chạy', tone: 'idle' }, { k: 'paused', label: 'Tạm dừng', tone: 'idle' },
  { k: 'config', label: 'Thiếu cấu hình', tone: 'warn' }, { k: 'blocked', label: 'Bị chặn', tone: 'bad' }, { k: 'http', label: 'Lỗi HTTP', tone: 'bad' },
];

export function AdminHome({ session }: { session: Session }) {
  const { data, error, loading, reload } = useApi<Home>(session, '/v1/admin/home');
  if (loading && !data) return <Loading />;
  if (error || !data) return <Notice kind="error">{error ?? 'Không tải được'}</Notice>;
  const a = data.activity;
  const active = data.tenants.filter((t) => t.status === 'active');

  return (
    <div className="ahome">
      <div className="briefing-meta">
        <p>24 giờ qua: {fmt(a.fetches)} lần thu thập, {fmt(a.documents)} tài liệu mới, {fmt(a.signals)} signal mới{a.denied ? `, ${fmt(a.denied)} lần bị chính sách chặn` : ''}.</p>
        <button className="btn btn-small btn-quiet" onClick={reload}>Tải lại</button>
      </div>
      <h1 className="briefing-lead serif">
        {data.todo.length === 0 ? <>Mọi thứ đang chạy ổn.</>
          : <>Có <mark>{data.todo.length} việc</mark> cần xử lý{data.todo.some((t) => t.tone === 'bad') ? <>, trong đó <mark>{data.todo.filter((t) => t.tone === 'bad').length} việc ảnh hưởng tenant</mark></> : ''}.</>}
      </h1>

      <div className="briefing-cols">
        <div className="briefing-queue">
          <section aria-labelledby="todo-h">
            <div className="section-head"><h2 id="todo-h">Việc cần làm</h2></div>
            {data.todo.length === 0 ? <p className="empty-note">Không có nguồn lỗi, tenant nào cũng đủ cấu hình, không Pack nào đang nháp.</p> : (
              <ul className="todo-list">
                {data.todo.map((t, i) => (
                  <li key={i}><span className={`todo-mark todo-${t.tone}`} aria-label={t.tone === 'bad' ? 'Ảnh hưởng tenant' : t.tone === 'info' ? 'Cần duyệt' : 'Nên xem'} /><a href={t.href}>{t.text}</a></li>
                ))}
              </ul>
            )}
          </section>

          <section aria-labelledby="ten-h">
            <div className="section-head"><h2 id="ten-h">Tenant</h2><a href="#/admin/tenants/new">Mở tenant mới</a></div>
            <div className="table-wrap">
              <table className="rows">
                <thead><tr><th>Tenant</th><th>Sẵn sàng</th><th className="num">Signal</th><th>AI tháng này</th></tr></thead>
                <tbody>
                  {data.tenants.map((t) => (
                    <tr key={t.id}>
                      <td><a className="row-title" href={`#/admin/tenants/${t.id}`}>{t.name}</a>
                        <span className="row-sub">{t.status === 'active' ? `${t.subscriptions} nguồn${t.open.length ? `; còn: ${t.open.slice(0, 2).map((c) => c.title.toLowerCase()).join(', ')}` : ''}` : <span className="sent-neg">Ngừng hoạt động</span>}</span></td>
                      <td data-label="Sẵn sàng">{t.checks ? (
                        <span className="progress"><span className="progress-track" aria-hidden="true"><span style={{ width: `${(t.ready / t.checks) * 100}%` }} /></span><span className="progress-text">{t.ready}/{t.checks}</span></span>
                      ) : <span className="muted">–</span>}</td>
                      <td data-label="Signal" className="num">{fmt(t.signals)}</td>
                      <td data-label="AI tháng này">{t.ai.budget > 0 ? (
                        <span className={t.ai.share !== null && t.ai.share >= 1 ? 'sent-neg' : t.ai.share !== null && t.ai.share >= 0.8 ? 'warn-text' : ''}>{fmt(t.ai.used)} / {fmt(t.ai.budget)}</span>
                      ) : <span className="muted">Tắt</span>}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            {active.length === 0 && <p className="empty-note">Chưa có tenant nào đang hoạt động.</p>}
          </section>
        </div>

        <aside className="briefing-side">
          <section aria-labelledby="src-h">
            <div className="section-head"><h2 id="src-h">Nguồn</h2><a href="#/admin/sources">{fmt(data.sources.total)} nguồn</a></div>
            <ul className="health-list">
              {HEALTH.map((h) => (
                <li key={h.k} className={data.sources.health[h.k] ? '' : 'zero'}><span className={`health health-${h.tone}`}>{h.label}</span><span className="ent-n">{fmt(data.sources.health[h.k])}</span></li>
              ))}
            </ul>
            {data.sources.failing.length > 0 && (
              <ul className="fail-list">
                {data.sources.failing.map((f) => (
                  <li key={f.id}><a href={`#/admin/sources/${f.id}`}>{f.name}</a><span className="row-sub">{f.problem}{f.reason ? `: ${f.reason}` : ''}</span></li>
                ))}
              </ul>
            )}
          </section>
          <section aria-labelledby="pk-h">
            <div className="section-head"><h2 id="pk-h">Pack</h2><a href="#/admin/packs">Tất cả</a></div>
            {data.packs.drafts.length === 0 && data.packs.unscored.length === 0 ? <p className="empty-note">Mọi Pack đang bật đều đã được đánh giá.</p> : (
              <ul className="fail-list">
                {data.packs.drafts.map((p) => <li key={`d${p.id}`}><a href={`#/admin/packs/${p.id}`}>{p.name}</a><span className="row-sub">Bản nháp: chạy bộ đánh giá rồi bật</span></li>)}
                {data.packs.unscored.map((p) => <li key={`u${p.id}`}><a href={`#/admin/packs/${p.id}`}>{p.name}</a><span className="row-sub">Đang bật, chưa có lần chạy bộ đánh giá</span></li>)}
              </ul>
            )}
          </section>
        </aside>
      </div>
    </div>
  );
}
