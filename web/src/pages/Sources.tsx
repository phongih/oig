import type { Session } from '../api';
import { ago, hostOf, PACK_LABEL } from '../format';
import { useApi } from '../hooks';
import { Loading, Notice, PageHead } from '../ui';

interface Row { id: string; kind: string; category: string; name: string; url: string; enabled: boolean; fetch_interval_minutes: number; last_fetched_at: string | null; pack_id: string; subscription_enabled: boolean }

export function Sources({ session }: { session: Session }) {
  const { data, error, loading } = useApi<{ data: Row[] }>(session, '/v1/sources');
  if (loading && !data) return <Loading />;
  if (error) return <Notice kind="error">{error}</Notice>;
  return (
    <>
      <PageHead title="Nguồn đang theo dõi" />
      {data && data.data.length === 0 ? (
        <Notice>Tenant này chưa theo dõi nguồn nào. Quản trị viên gắn nguồn cho tenant ở phần quản trị.</Notice>
      ) : (
        <table className="rows">
          <thead><tr><th>Nguồn</th><th>Pack</th><th>Chu kỳ</th><th>Thu thập gần nhất</th></tr></thead>
          <tbody>
            {data?.data.map((s) => (
              <tr key={`${s.id}-${s.pack_id}`}>
                <td><span className="row-title">{s.name}</span><span className="row-sub">{hostOf(s.url)}, {s.category}</span></td>
                <td data-label="Pack">{PACK_LABEL[s.pack_id] ?? s.pack_id}</td>
                <td data-label="Chu kỳ">{s.enabled && s.subscription_enabled ? `${s.fetch_interval_minutes} phút` : <span className="muted">Tạm dừng</span>}</td>
                <td data-label="Thu thập gần nhất" className="nowrap" title={s.last_fetched_at ?? ''}>{s.last_fetched_at ? ago(s.last_fetched_at) : <span className="muted">Chưa chạy</span>}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </>
  );
}
