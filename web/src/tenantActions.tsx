import { api, type Session } from './api';
import { confirmDialog, promptDialog } from './dialog';

const fmt = (n: number) => n.toLocaleString('vi-VN');

/** Ask for a monthly AI token budget and save it. Resolves true when changed. */
export async function editBudget(session: Session, t: { id: string; name: string; llm_monthly_token_budget: number }): Promise<boolean> {
  const v = await promptDialog({
    title: `Ngân sách AI cho ${t.name}`,
    body: <p>Số token tối đa mỗi tháng. Mỗi tài liệu tốn khoảng 2.000–3.000 token; tin trùng lặp không tốn token. Khi hết ngân sách, OIG tự chuyển sang quy tắc từ khoá.</p>,
    label: 'Token mỗi tháng', inputMode: 'numeric', defaultValue: String(t.llm_monthly_token_budget),
    help: 'Ví dụ 200000 (khoảng 80 tài liệu). Nhập 0 để tắt AI.', confirmLabel: 'Lưu',
    validate: (x) => (/^[\d.,\s]+$/.test(x.trim()) ? null : 'Chỉ nhập số, ví dụ 200000'),
  });
  if (v === null) return false;
  const monthlyTokens = Number(v.replace(/\D/g, ''));
  if (monthlyTokens > 0 && monthlyTokens < 10_000 && !(await confirmDialog({
    title: 'Ngân sách rất thấp',
    body: <p>{fmt(monthlyTokens)} token chỉ đủ cho dưới 5 tài liệu. Vẫn đặt mức này?</p>, confirmLabel: 'Vẫn đặt',
  }))) return false;
  await api(session, `/v1/admin/tenants/${t.id}/llm-budget`, { method: 'PUT', body: { monthlyTokens } });
  return true;
}
