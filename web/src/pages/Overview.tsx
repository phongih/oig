import { useState } from 'react';
import type { Session, Stats } from '../api';
import { ago, PACK_LABEL } from '../format';
import { useApi } from '../hooks';
import { Loading, Notice, PageHead } from '../ui';

function DailyBars({ daily }: { daily: Stats['daily'] }) {
  const [hover, setHover] = useState<number | null>(null);
  const max = Math.max(1, ...daily.map((d) => d.n));
  const W = 560, H = 120, gap = 2, bw = (W - gap * (daily.length - 1)) / daily.length;
  const fmt = (day: string) => new Date(`${day}T00:00:00`).toLocaleDateString('vi-VN', { day: 'numeric', month: 'numeric' });
  return (
    <figure className="chart">
      <figcaption>Signal được phát hiện mỗi ngày, 14 ngày qua</figcaption>
      <div className="chart-plot">
        <svg viewBox={`0 0 ${W} ${H + 18}`} role="img" aria-label="Biểu đồ cột số signal mới mỗi ngày">
          <line x1="0" x2={W} y1={H} y2={H} className="axis" />
          {daily.map((d, i) => {
            const h = d.n === 0 ? 0 : Math.max(3, (d.n / max) * (H - 8));
            const x = i * (bw + gap);
            return (
              <g key={d.day} onMouseEnter={() => setHover(i)} onMouseLeave={() => setHover(null)}
                onFocus={() => setHover(i)} onBlur={() => setHover(null)} tabIndex={0}
                aria-label={`${fmt(d.day)}: ${d.n} signal`}>
                <rect x={x} y={0} width={bw} height={H} className="hit" />
                {h > 0 && <path className={`bar ${hover === i ? 'on' : ''}`}
                  d={`M${x},${H} V${H - h + 4} q0,-4 4,-4 h${bw - 8} q4,0 4,4 V${H} Z`} />}
                {(i === 0 || i === daily.length - 1 || i % 7 === 0) &&
                  <text x={x + bw / 2} y={H + 14} textAnchor="middle" className="tick">{fmt(d.day)}</text>}
              </g>
            );
          })}
        </svg>
        {hover !== null && daily[hover] && (
          <div className="tooltip" style={{ left: `${((hover + 0.5) / daily.length) * 100}%` }}>
            <strong>{daily[hover]!.n}</strong> signal<br /><span className="muted">{fmt(daily[hover]!.day)}</span>
          </div>
        )}
      </div>
      <table className="sr-only">
        <caption>Signal mới mỗi ngày</caption>
        <tbody>{daily.map((d) => <tr key={d.day}><th>{d.day}</th><td>{d.n}</td></tr>)}</tbody>
      </table>
    </figure>
  );
}

export function Overview({ session }: { session: Session }) {
  const { data, error, loading } = useApi<Stats>(session, '/v1/stats');
  if (loading && !data) return <Loading />;
  if (error) return <Notice kind="error">Không tải được số liệu: {error}</Notice>;
  if (!data) return null;
  const total = Object.values(data.byStatus).reduce((a, b) => a + (b ?? 0), 0);

  return (
    <>
      <PageHead title={`Chào ${session.label}`}>
        <span className="muted">
          {data.sources.n} nguồn đang theo dõi, lần thu thập gần nhất {ago(data.sources.last_fetched_at)}
        </span>
      </PageHead>

      <section className="lead">
        {data.fresh_unverified > 0 ? (
          <p className="lead-line">
            <a href="#/signals?status=unverified&posted=48">{data.fresh_unverified} signal mới trong 48 giờ</a> đang chờ bạn xác minh.
          </p>
        ) : data.last24h > 0 ? (
          <>
            <p className="lead-line">Không có bài đăng nào trong 48 giờ qua cần xác minh.</p>
            <p className="muted lead-note">
              OIG phát hiện <a href="#/signals">{data.last24h} signal trong 24 giờ qua</a>, nhưng các bài chứa chúng đã đăng từ trước đó.
              Signal của bài đăng hơn 48 giờ được tự chuyển sang Hết hạn{data.byStatus.expired ? ` (hiện có ${data.byStatus.expired})` : ''}.
            </p>
          </>
        ) : (
          <p className="lead-line">Không có bài đăng nào trong 48 giờ qua cần xác minh.</p>
        )}
      </section>

      <dl className="figures">
        <div><dt>Phát hiện 24 giờ qua</dt><dd>{data.last24h}</dd></div>
        <div><dt>Phát hiện 7 ngày qua</dt><dd>{data.last7d}</dd></div>
        <div><dt>Đã xác minh</dt><dd>{data.byStatus.verified ?? 0}</dd></div>
        <div><dt>Tổng signal</dt><dd>{total}</dd></div>
      </dl>

      <DailyBars daily={data.daily} />

      {data.byPack.length > 0 && (
        <section>
          <h2>Theo Domain Pack</h2>
          <ul className="plain-list">
            {data.byPack.map((p) => (
              <li key={p.pack_id}><a href={`#/signals?pack=${p.pack_id}`}>{PACK_LABEL[p.pack_id] ?? p.pack_id}</a><span className="num">{p.n}</span></li>
            ))}
          </ul>
        </section>
      )}
    </>
  );
}
