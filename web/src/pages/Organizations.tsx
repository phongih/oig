import { useEffect, useMemo, useState } from 'react';
import type { Session } from '../api';
import { useApi } from '../hooks';
import { go } from '../router';
import { Loading, Notice, PageHead } from '../ui';

interface Org {
  id: string; name: string; kind: string; subtype: string | null; tags: string[];
  province: string | null; district: string | null; address: string | null;
  location: { lat: number; lng: number } | null; distanceKm: number | null;
  website: string | null; entityKey: string | null; source: string;
}
interface Result { data: Org[]; total: number; limit: number; offset: number }

const PAGE = 50;
const FIELDS = ['q', 'kind', 'subtype', 'tag', 'province', 'district', 'near', 'radiusKm'] as const;
const LABEL: Record<(typeof FIELDS)[number], string> = {
  q: 'Từ khóa', kind: 'Loại', subtype: 'Loại phụ', tag: 'Thẻ', province: 'Tỉnh / thành', district: 'Quận / huyện', near: 'Tọa độ (lat,lng)', radiusKm: 'Bán kính (km)',
};
const HINT: Partial<Record<(typeof FIELDS)[number], string>> = {
  kind: 'school, kindergarten', province: 'TP.HCM', district: 'Quận 7', near: '10.7296,106.7210',
};

export function Organizations({ session, route }: { session: Session; route: string }) {
  const q = useMemo(() => new URLSearchParams(route.split('?')[1] ?? ''), [route]);
  const offset = Number(q.get('offset') ?? 0) || 0;
  const [draft, setDraft] = useState<Record<string, string>>(() => Object.fromEntries(FIELDS.map((f) => [f, q.get(f) ?? ''])));
  useEffect(() => { setDraft(Object.fromEntries(FIELDS.map((f) => [f, q.get(f) ?? '']))); }, [q]);
  const [geoErr, setGeoErr] = useState<string | null>(null);

  const params = new URLSearchParams({ limit: String(PAGE), offset: String(offset) });
  for (const f of FIELDS) { const v = q.get(f); if (v && (f !== 'radiusKm' || q.get('near'))) params.set(f, v); }
  // Tenant console (API key): /v1/organizations, no tenant to pick. Admin console (Google / token): choose a tenant, read via the admin route.
  const isAdmin = session.mode === 'admin';
  const base = isAdmin ? '/admin/organizations' : '/organizations';
  const tid = isAdmin ? (q.get('tid') ?? '') : '';
  const ready = !isAdmin || !!tid;
  const { data: tenants } = useApi<{ data: { id: string; name: string; status: string }[] }>(session, isAdmin ? '/v1/admin/tenants' : null);
  const { data, error, loading } = useApi<Result>(session, !ready ? null : isAdmin ? `/v1/admin/tenants/${tid}/organizations?${params}` : `/v1/organizations?${params}`);

  const apply = (extra: Record<string, string> = {}) => {
    const n = new URLSearchParams();
    if (isAdmin && tid) n.set('tid', tid);
    for (const f of FIELDS) { const v = (extra[f] ?? draft[f] ?? '').trim(); if (v) n.set(f, v); }
    go(`${base}?${n}`);
  };
  const page = (to: number) => { const n = new URLSearchParams(q); if (to > 0) n.set('offset', String(to)); else n.delete('offset'); go(`${base}?${n}`); };
  const locate = () => {
    setGeoErr(null);
    if (!navigator.geolocation) { setGeoErr('Trình duyệt không hỗ trợ định vị.'); return; }
    navigator.geolocation.getCurrentPosition(
      (p) => { const near = `${p.coords.latitude.toFixed(5)},${p.coords.longitude.toFixed(5)}`; setDraft((d) => ({ ...d, near })); apply({ ...draft, near }); },
      () => setGeoErr('Không lấy được vị trí. Hãy nhập tọa độ tay.'),
      { timeout: 8000 },
    );
  };

  return (
    <>
      <PageHead title="Tổ chức" />
      <form className="filters" onSubmit={(e) => { e.preventDefault(); apply(); }}>
        {isAdmin && <label className="field">
          <span>Tenant</span>
          <select value={tid} onChange={(e) => go(e.target.value ? `${base}?tid=${e.target.value}` : base)}>
            <option value="">Chọn tenant</option>
            {tenants?.data.map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}
          </select>
        </label>}
        {FIELDS.map((f) => (
          <label key={f} className="field">
            <span>{LABEL[f]}</span>
            <input value={draft[f] ?? ''} placeholder={HINT[f]} inputMode={f === 'radiusKm' ? 'decimal' : undefined}
              onChange={(e) => setDraft((d) => ({ ...d, [f]: e.target.value }))} />
          </label>
        ))}
        <button className="btn btn-primary" type="submit">Tìm</button>
        <button className="btn" type="button" onClick={locate}>Quanh tôi</button>
        <button className="btn btn-quiet" type="button" onClick={() => go(tid ? `${base}?tid=${tid}` : base)}>Xóa lọc</button>
      </form>
      {geoErr && <Notice kind="error">{geoErr}</Notice>}
      {error && <Notice kind="error">{error}</Notice>}
      {!ready && <Notice>Chọn tenant để xem tổ chức của tenant đó.</Notice>}
      {ready && loading && !data ? <Loading /> : ready && data && (
        data.total === 0 ? <Notice>Không có tổ chức nào khớp. Thử bỏ bớt bộ lọc, hoặc nhập dữ liệu qua <code>POST /v2/organizations/import</code>.</Notice> : (
          <>
            <p className="muted" aria-live="polite">{data.total} tổ chức{data.total > PAGE && `, hiển thị ${offset + 1}–${offset + data.data.length}`}</p>
            {data.data.some((o) => o.source === 'osm') && <p className="muted">Một phần dữ liệu từ OpenStreetMap, © OpenStreetMap contributors (ODbL).</p>}
            <table className="rows">
              <thead><tr><th>Tên</th><th>Loại</th><th>Khu vực</th>{params.has('near') && <th className="num">Cách</th>}<th>Signal</th></tr></thead>
              <tbody>
                {data.data.map((o) => (
                  <tr key={o.id}>
                    <td>
                      <span className="row-title">{o.website ? <a href={o.website} target="_blank" rel="noreferrer noopener">{o.name}</a> : o.name}</span>
                      {o.address && <span className="row-sub">{o.address}</span>}
                      {o.tags.length > 0 && <span className="row-sub">{o.tags.join(', ')}</span>}
                    </td>
                    <td data-label="Loại">{o.kind}{o.subtype && <span className="row-sub">{o.subtype}</span>}</td>
                    <td data-label="Khu vực">{[o.district, o.province].filter(Boolean).join(', ') || <span className="muted">—</span>}</td>
                    {params.has('near') && <td data-label="Cách" className="num nowrap">{o.distanceKm == null ? '' : `${o.distanceKm} km`}</td>}
                    <td data-label="Signal">{o.entityKey ? <a href={`#/signals?status=all&school=${encodeURIComponent(o.entityKey)}`}>Xem tin</a> : <span className="muted">—</span>}</td>
                  </tr>
                ))}
              </tbody>
            </table>
            {data.total > PAGE && (
              <p className="row-actions">
                <button className="btn btn-small" disabled={offset === 0} onClick={() => page(Math.max(0, offset - PAGE))}>Trang trước</button>
                <button className="btn btn-small" disabled={offset + PAGE >= data.total} onClick={() => page(offset + PAGE)}>Trang sau</button>
              </p>
            )}
          </>
        )
      )}
    </>
  );
}
