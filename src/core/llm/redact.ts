/**
 * ADR-001 §2.4 rule 7: personal contact data is removed before any text
 * leaves OIG for an LLM. Evidence and documents keep the original.
 */
const EMAIL = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
// Phone-like runs: optional +, 9–15 digits with common separators. Requires ≥ 9 digits to avoid dates/prices.
const PHONE = /(?<![\w/])(?:\+?\d[\d .\-()]{7,}\d)(?![\w/])/g;

export function redactPII(text: string): string {
  return text.replace(EMAIL, '[email]').replace(PHONE, (m) => {
    // Grouped thousands (250.000.000, 1,250,000) are amounts, not phones.
    if (/^[1-9]\d{0,2}(?:[.,]\d{3})+$/.test(m)) return m;
    const digits = m.replace(/\D/g, '');
    return digits.length >= 9 && digits.length <= 15 ? '[phone]' : m;
  });
}
