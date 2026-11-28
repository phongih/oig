const rtf = new Intl.RelativeTimeFormat('vi', { numeric: 'auto' });
const dtf = new Intl.DateTimeFormat('vi-VN', { dateStyle: 'medium', timeStyle: 'short', timeZone: 'Asia/Ho_Chi_Minh' });

/** Relative time, lower-case so it reads naturally mid-sentence ("mới nhất hôm qua"). */
export function ago(iso: string | null | undefined): string {
  if (!iso) return '—';
  return relative(iso).replace(/^\p{Lu}/u, (c) => c.toLowerCase());
}

function relative(iso: string): string {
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
  verified: 'Đã xác nhận',
  rejected: 'Đã bác bỏ',
  expired: 'Đã lưu trữ',
};

/** Pack display names. Built-in ones here; imported packs are added at login from the API (rememberPackNames). */
export const PACK_LABEL: Record<string, string> = {
  referral: 'Referral',
  education: 'Thị trường giáo dục',
  'learning-market': 'Thị trường học tập',
};
export function rememberPackNames(list: { id: string; name?: string }[] | undefined) {
  for (const p of list ?? []) if (p.name) PACK_LABEL[p.id] = p.name;
}

export function hostOf(url: string | null | undefined): string {
  if (!url) return '';
  try {
    return new URL(url).hostname.replace(/^www\./, '');
  } catch {
    return url;
  }
}

export const TOPIC_LABEL: Record<string, string> = {
  tuition: 'Học phí', curriculum: 'Chương trình học', facilities: 'Cơ sở vật chất', teachers: 'Đội ngũ giáo viên',
  outcomes: 'Đầu ra / Kết quả', location: 'Vị trí / Đi lại', class_size: 'Sĩ số lớp', extracurricular: 'Hoạt động ngoại khóa',
  admissions: 'Tuyển sinh / Sự kiện', scholarship: 'Học bổng', recruitment: 'Tuyển dụng',
};
export const SENTIMENT_LABEL: Record<string, string> = { positive: 'Tích cực', negative: 'Tiêu cực', neutral: 'Trung lập', mixed: 'Trái chiều' };
export const KIND_LABEL: Record<string, string> = { official: 'Trường tự đăng', press: 'Báo chí', parent: 'Ý kiến phụ huynh', other: 'Khác' };
