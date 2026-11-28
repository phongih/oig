import { useMemo } from 'react';
import type { Session, Signal } from '../api';
import { ago, hostOf, PACK_LABEL, TOPIC_LABEL } from '../format';
import { useApi } from '../hooks';
import { go } from '../router';
import { Loading, Notice, PageHead, Segmented, Status } from '../ui';

type StatusFilter = 'all' | 'unverified' | 'verified' | 'rejected' | 'expired';
type PostedFilter = 'all' | '24' | '48' | '168';

function useQuery(route: string) {
  return useMemo(() => new URLSearchParams(route.split('?')[1] ?? ''), [route]);
}

export function Signals({ session, route }: { session: Session; route: string }) {
  const q = useQuery(route);
  const status = (q.get('status') ?? 'all') as StatusFilter;
  const posted = (q.get('posted') ?? 'all') as PostedFilter;
  const pack = q.get('pack') ?? '';
  const school = q.get('school') ?? '';
  const topic = q.get('topic') ?? '';
  const cursor = q.get('cursor') ?? '';

  const params = new URLSearchParams({ limit: '50' });
  if (status !== 'all') params.set('status', status);
  if (posted !== 'all') params.set('postedWithinHours', posted);
  if (pack) params.set('pack', pack);
  if (school) params.set('school', school);
  if (topic) params.set('topic', topic);
  if (cursor) params.set('cursor', cursor);
  const { data, error, loading } = useApi<{ data: Signal[]; nextCursor: string | null }>(session, `/v1/signals?${params}`);

  const set = (k: string, v: string) => {
    const n = new URLSearchParams(q);
    if (!v || v === 'all') n.delete(k); else n.set(k, v);
    n.delete('cursor');
    go(`/signals?${n}`);
  };

  return (
    <>
      <PageHead title="Signal" />
      <div className="filters">
        <Segmented label="Trạng thái" value={status} onChange={(v) => set('status', v)} options={[
          { value: 'all', label: 'Tất cả' }, { value: 'unverified', label: 'Chưa xác minh' },
          { value: 'verified', label: 'Đã xác minh' }, { value: 'rejected', label: 'Từ chối' }, { value: 'expired', label: 'Hết hạn' },
        ]} />
        <Segmented label="Thời gian đăng" value={posted} onChange={(v) => set('posted', v)} options={[
          { value: 'all', label: 'Mọi lúc' }, { value: '24', label: '24 giờ' }, { value: '48', label: '48 giờ' }, { value: '168', label: '7 ngày' },
        ]} />
        {pack && <button className="chip" onClick={() => set('pack', '')}>{PACK_LABEL[pack] ?? pack} <span aria-label="Bỏ lọc">×</span></button>}
        {school && <button className="chip" onClick={() => set('school', '')}>Trường: {school} <span aria-label="Bỏ lọc">×</span></button>}
        {topic && <button className="chip" onClick={() => set('topic', '')}>{TOPIC_LABEL[topic] ?? topic} <span aria-label="Bỏ lọc">×</span></button>}
      </div>

      {error && <Notice kind="error">Không tải được danh sách: {error}</Notice>}
      {loading && !data && <Loading />}
      {data && data.data.length === 0 && (
        <Notice>Không có signal nào khớp bộ lọc. Thử nới khoảng thời gian, hoặc kiểm tra trang Nguồn để xem lần thu thập gần nhất.</Notice>
      )}
      {data && data.data.length > 0 && (
        <table className="rows">
          <thead>
            <tr><th>Signal</th><th>Trạng thái</th><th>Đăng</th><th className="num">Lần xuất hiện</th><th>Phát hiện</th></tr>
          </thead>
          <tbody>
            {data.data.map((s) => (
              <tr key={s.id} onClick={() => go(`/signals/${s.id}`)} className="clickable">
                <td>
                  <a href={`#/signals/${s.id}`} className="row-title" onClick={(e) => e.stopPropagation()}>{s.label}</a>
                  <span className="row-sub">{Array.isArray(s.payload.topics) ? `${(s.payload.topics as string[]).map((t) => (s.payload.topicLabels as Record<string, string> | undefined)?.[t] ?? TOPIC_LABEL[t] ?? t).join(', ')}, ` : ''}{PACK_LABEL[s.pack_id] ?? s.pack_id}{s.payload.sourceName ? `, ${String(s.payload.sourceName)}` : ''}{s.payload.documentUrl ? ` (${hostOf(String(s.payload.documentUrl))})` : ''}</span>
                </td>
                <td data-label="Trạng thái"><Status value={s.status} /></td>
                <td data-label="Đăng" className="nowrap" title={s.event_at ?? ''}>{ago(s.event_at)}</td>
                <td data-label="Lần xuất hiện" className="num">{s.occurrence_count}</td>
                <td data-label="Phát hiện" className="nowrap" title={s.first_seen_at}>{ago(s.first_seen_at)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {data?.nextCursor && (
        <p><button className="btn" onClick={() => { const n = new URLSearchParams(q); n.set('cursor', data.nextCursor!); go(`/signals?${n}`); }}>Trang tiếp</button></p>
      )}
    </>
  );
}
