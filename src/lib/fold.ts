/**
 * Matching keys for Vietnamese text: lowercase, diacritics stripped (đ → d),
 * whitespace collapsed. Used for accent-insensitive search; never for display.
 */
export function fold(s: string): string {
  return s
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/đ/g, 'd')
    .replace(/Đ/g, 'd')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

// Administrative-area words that people write or omit freely: "Quận 7" = "Q.7" = "7";
// "Thành phố Hồ Chí Minh" = "TP.HCM" = "Hồ Chí Minh".
const ADMIN_PREFIX = /^(thanh pho|tp|quan|q|huyen|thi xa|tx|tinh)(?=\s|\d)\s*/;
const ADMIN_ALIASES: Record<string, string> = {
  hcm: 'ho chi minh',
  hcmc: 'ho chi minh',
  tphcm: 'ho chi minh',
  'sai gon': 'ho chi minh',
  saigon: 'ho chi minh',
  'ho chi minh city': 'ho chi minh',
  'ha noi city': 'ha noi',
  'da nang city': 'da nang',
};

/** Key for province / district comparison; null when there is nothing to compare. */
export function adminKey(s: string | null | undefined): string | null {
  if (!s) return null;
  let k = fold(s).replace(/[.,]/g, ' ').replace(/\s+/g, ' ').trim();
  k = k.replace(ADMIN_PREFIX, '').trim();
  k = ADMIN_ALIASES[k] ?? k;
  return k || null;
}
