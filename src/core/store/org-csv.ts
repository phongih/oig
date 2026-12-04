import { fold } from '../../lib/fold.js';
import { parseCsv } from '../../lib/csv.js';

/** CSV column → organization field. Headers are matched without accents or case; Vietnamese and English names both work. */
const HEADERS: Record<string, string> = {
  name: 'name', ten: 'name', 'ten truong': 'name', 'ten to chuc': 'name',
  aliases: 'aliases', 'ten khac': 'aliases', 'bi danh': 'aliases',
  kind: 'kind', loai: 'kind', 'loai hinh': 'kind',
  subtype: 'subtype', 'loai phu': 'subtype',
  tags: 'tags', the: 'tags', tag: 'tags',
  country: 'country', 'quoc gia': 'country',
  province: 'province', tinh: 'province', 'tinh thanh': 'province', 'thanh pho': 'province',
  district: 'district', quan: 'district', huyen: 'district', 'quan huyen': 'district',
  ward: 'ward', phuong: 'ward', xa: 'ward', 'phuong xa': 'ward',
  address: 'address', 'dia chi': 'address',
  lat: 'lat', latitude: 'lat', 'vi do': 'lat',
  lng: 'lng', lon: 'lng', long: 'lng', longitude: 'lng', 'kinh do': 'lng',
  website: 'website', web: 'website', url: 'website',
  entitykey: 'entityKey', entity: 'entityKey', 'entity key': 'entityKey',
  sourceref: 'sourceRef', 'source ref': 'sourceRef', id: 'sourceRef', 'ma': 'sourceRef',
};

export interface CsvRowResult { line: number; item: Record<string, unknown> }
export interface CsvParse { rows: CsvRowResult[]; unknownColumns: string[]; error?: string }

const list = (s: string) => s.split(/[;|]/).map((x) => x.trim()).filter(Boolean);
const num = (s: string) => Number(s.replace(',', '.'));

/** Turns CSV text into import items. Unknown columns are reported, not fatal; blank cells are left out. */
export function csvToOrganizations(text: string, defaults: { source?: string } = {}): CsvParse {
  const table = parseCsv(text);
  if (table.length < 2) return { rows: [], unknownColumns: [], error: 'File cần dòng tiêu đề và ít nhất một dòng dữ liệu' };
  const head = table[0]!.map((h) => HEADERS[fold(h).replace(/[/_-]+/g, ' ').replace(/\s+/g, ' ')] ?? null);
  const unknownColumns = table[0]!.filter((_, i) => !head[i]);
  if (!head.includes('name')) return { rows: [], unknownColumns, error: 'Thiếu cột tên (name / tên / tên trường)' };
  const rows = table.slice(1).map((cells, i) => {
    const item: Record<string, unknown> = {};
    head.forEach((field, c) => {
      const v = (cells[c] ?? '').trim();
      if (!field || v === '') return;
      if (field === 'aliases' || field === 'tags') item[field] = list(v);
      else if (field === 'lat' || field === 'lng') item[field] = num(v);
      else item[field] = v;
    });
    if (defaults.source && item.source === undefined) item.source = defaults.source;
    return { line: i + 2, item };
  });
  return { rows, unknownColumns };
}
