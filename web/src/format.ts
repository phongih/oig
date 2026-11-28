const rtf = new Intl.RelativeTimeFormat('vi', { numeric: 'auto' });
const dtf = new Intl.DateTimeFormat('vi-VN', { dateStyle: 'medium', timeStyle: 'short', timeZone: 'Asia/Ho_Chi_Minh' });

export function ago(iso: string | null | undefined): string {
  if (!iso) return '—';
  const s = (new Date(iso).getTime() - Date.now()) / 1000;
  const abs = Math.abs(s);
  if (abs < 60) return rtf.format(Math.round(s), 'second');
  if (abs < 3600) return rtf.format(Math.round(s / 60), 'minute');
  if (abs < 86400) return rtf.format(Math.round(s / 3600), 'hour');
  return rtf.format(Math.round(s / 86400), 'day');
}

export function when(iso: string | null | undefined): string {
  return iso ? dtf.format(new Date(iso)) : '—';
}

export const STATUS_LABEL: Record<string, string> = {
  unverified: 'Chưa xác minh',
  verified: 'Đã xác minh',
  rejected: 'Đã từ chối',
  expired: 'Hết hạn',
};

export const PACK_LABEL: Record<string, string> = {
  referral: 'Referral',
  education: 'Thị trường giáo dục',
  'learning-market': 'Thị trường học tập',
};

export function hostOf(url: string | null | undefined): string {
  if (!url) return '';
  try {
    return new URL(url).hostname.replace(/^www\./, '');
  } catch {
    return url;
  }
}
