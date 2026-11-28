import { useMemo, useState } from 'react';
import type { Session } from '../api';
import { ago } from '../format';
import { useApi } from '../hooks';
import { Loading, Notice, PageHead, Segmented } from '../ui';

interface Cell { school: string; school_name: string; topic: string; n: number; negative: number; unread: number; latest: string }
interface Matrix { days: number; topics: { id: string; label: string }[]; cells: Cell[] }

/** School × topic grid: the parent-review comparison sheet, kept up to date by OIG. */
export function Market({ session }: { session: Session }) {
  const [days, setDays] = useState<'30' | '90' | '365'>('90');
  const { data, error, loading } = useApi<Matrix>(session, `/v1/packs/education/matrix?days=${days}`);

  const grid = useMemo(() => {
    if (!data) return null;
    const schools = new Map<string, { id: string; name: string; total: number; latest: string; cells: Map<string, Cell> }>();
    for (const c of data.cells) {
      const s = schools.get(c.school) ?? { id: c.school, name: c.school_name, total: 0, latest: c.latest, cells: new Map() };
      s.total += c.n;
      if (c.latest > s.latest) s.latest = c.latest;
      s.cells.set(c.topic, c);
      schools.set(c.school, s);
    }
    const rows = [...schools.values()].sort((a, b) => (a.id === 'market' ? 1 : b.id === 'market' ? -1 : b.total - a.total));
    const max = Math.max(1, ...data.cells.map((c) => c.n));
    return { rows, max };
  }, [data]);

  return (
    <>
      <PageHead title="Thị trường">
        <Segmented label="Khoảng thời gian" value={days} onChange={setDays}
          options={[{ value: '30', label: '30 ngày' }, { value: '90', label: '90 ngày' }, { value: '365', label: '1 năm' }]} />
      </PageHead>
      <p className="muted lead-note">Số tin theo trường và chủ đề. Bấm vào một ô để xem các tin. Ô viền đỏ có tin mang sắc thái tiêu cực.</p>
      {error && <Notice kind="error">{error}</Notice>}
      {loading && !data && <Loading />}
      {grid && grid.rows.length === 0 && (
        <Notice>Chưa có tin nào. Quản trị viên gắn nguồn cho tenant với Domain Pack “Thị trường giáo dục” và điền danh sách trường theo dõi.</Notice>
      )}
      {data && grid && grid.rows.length > 0 && (
        <div className="matrix-wrap">
          <table className="matrix">
            <thead>
              <tr>
                <th scope="col" className="matrix-school">Trường</th>
                {data.topics.map((t) => <th key={t.id} scope="col"><span>{t.label}</span></th>)}
                <th scope="col" className="num">Tổng</th>
              </tr>
            </thead>
            <tbody>
              {grid.rows.map((s) => (
                <tr key={s.id}>
                  <th scope="row" className="matrix-school">
                    <a href={`#/signals?pack=education&school=${encodeURIComponent(s.id)}`}>{s.name}</a>
                    <span className="row-sub">mới nhất {ago(s.latest)}</span>
                  </th>
                  {data.topics.map((t) => {
                    const c = s.cells.get(t.id);
                    if (!c) return <td key={t.id} className="cell empty" aria-label={`${s.name}, ${t.label}: 0`}>·</td>;
                    // Few items: shade by absolute count; many: relative to the busiest cell.
                    const level = grid.max <= 4 ? Math.min(c.n, 4) : Math.max(1, Math.ceil((c.n / grid.max) * 4));
                    return (
                      <td key={t.id} className={`cell l${level} ${c.negative ? 'neg' : ''}`}>
                        <a href={`#/signals?pack=education&school=${encodeURIComponent(s.id)}&topic=${t.id}`}
                          aria-label={`${s.name}, ${t.label}: ${c.n} tin${c.negative ? `, ${c.negative} tiêu cực` : ''}${c.unread ? `, ${c.unread} chưa xem` : ''}`}
                          title={`${c.n} tin${c.negative ? `, ${c.negative} tiêu cực` : ''}${c.unread ? `, ${c.unread} chưa xem` : ''}`}>
                          {c.n}{c.unread > 0 && <span className="dot" aria-hidden="true" />}
                        </a>
                      </td>
                    );
                  })}
                  <td className="num total">{s.total}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      <p className="muted small">Chấm xanh: có tin chưa xem. Một tin có thể thuộc nhiều chủ đề.</p>
    </>
  );
}
