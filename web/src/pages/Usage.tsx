import type { Session } from '../api';
import { useApi } from '../hooks';
import { Loading, Notice, PageHead } from '../ui';

interface U { monthlyTokenBudget: number; calls: number; input_tokens: number; output_tokens: number }
const n = (x: number) => x.toLocaleString('vi-VN');

export function Usage({ session }: { session: Session }) {
  const { data, error, loading } = useApi<U>(session, '/v1/usage/llm');
  if (loading && !data) return <Loading />;
  if (error) return <Notice kind="error">{error}</Notice>;
  if (!data) return null;
  const used = data.input_tokens + data.output_tokens;
  const pct = data.monthlyTokenBudget > 0 ? Math.min(100, (used / data.monthlyTokenBudget) * 100) : 0;
  return (
    <>
      <PageHead title="Sử dụng AI tháng này" />
      {data.monthlyTokenBudget === 0 ? (
        <Notice>AI đang tắt cho tenant này (ngân sách 0). Quản trị viên đặt ngân sách token theo tháng để bật.</Notice>
      ) : (
        <div className="meter" role="meter" aria-valuemin={0} aria-valuemax={data.monthlyTokenBudget} aria-valuenow={used} aria-label="Token đã dùng">
          <div className="meter-bar"><span style={{ width: `${pct}%` }} /></div>
          <p><strong>{n(used)}</strong> / {n(data.monthlyTokenBudget)} token ({pct.toFixed(1)}%)</p>
        </div>
      )}
      <dl className="figures">
        <div><dt>Lần gọi</dt><dd>{n(data.calls)}</dd></div>
        <div><dt>Token vào</dt><dd>{n(data.input_tokens)}</dd></div>
        <div><dt>Token ra</dt><dd>{n(data.output_tokens)}</dd></div>
      </dl>
      <p className="muted">Kết quả trùng được lấy từ cache và không tính vào ngân sách. Email và số điện thoại được ẩn trước khi gửi cho AI.</p>
    </>
  );
}
