import * as cheerio from 'cheerio';

/** HTML → readable plain text (scripts/styles/nav removed, whitespace collapsed). */
export function htmlToText(html: string): string {
  if (!/[<&]/.test(html)) return collapse(html);
  const $ = cheerio.load(html);
  $('script, style, noscript, template, svg, iframe').remove();
  $('br').replaceWith('\n');
  $('p, div, li, h1, h2, h3, h4, h5, h6, tr, blockquote, pre').each((_, el) => {
    $(el).append('\n');
  });
  return collapse($.root().text());
}

export function collapse(s: string): string {
  return s
    .replace(/\r/g, '')
    .replace(/[ \t\f\v ]+/g, ' ')
    .replace(/ *\n */g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

export function decodeBody(body: Uint8Array, contentType: string | null): string {
  const m = /charset=([^;]+)/i.exec(contentType ?? '');
  const charset = m?.[1]?.trim().toLowerCase() ?? 'utf-8';
  try {
    return new TextDecoder(charset).decode(body);
  } catch {
    return new TextDecoder('utf-8').decode(body);
  }
}
