import { useEffect, useMemo, useState } from 'react';
import type { Session } from '../api';
import { useApi } from '../hooks';
import { go } from '../router';
import { Loading, Notice, PageHead } from '../ui';

interface Org {
  id: string; name: string; kind: string; subtype: string | null; tags: string[];
  province: string | null; district: string | null; address: string | null;
  location: { lat: number; lng: number } | null; distanceKm: number | null;
  website: string | null; entityKey: string | null;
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

/** Tenant tab (admin) passes tenantId; the tenant console omits it and reads its own organizations. */
export function Organizations({ session, route, tenantId }: { session: Session; route: string; tenantId?: string }) {
  const isAdmin = session.mode === 'admin';
  const base = tenantId ? `/admin/tenants/${tenantId}` : '/organizations';
  const toUrl = (n: URLSearchParams) => {
    const s = n.toString();
    return tenantId ? `${base}?tab=organizations${s ? `&${s}` : ''}` : `${base}${s ? `?${s}` : ''}`;
  };
  const q = useMemo(() => new URLSearchParams(route.split('?')[1] ?? ''), [route]);
  const offset = Number(q.get('offset') ?? 0) || 0;
  const [draft, setDraft] = useState<Record<string, string>>(() => Object.fromEntries(FIELDS.map((f) => [f, q.get(f) ?? ''])));
  useEffect(() => { setDraft(Object.fromEntries(FIELDS.map((f) => [f, q.get(f) ?? '']))); }, [q]);
  const [geoErr, setGeoErr] = useState<string | null>(null);

  const params = new URLSearchParams({ limit: String(PAGE), offset: String(offset) });
  for (const f of FIELDS) { const v = q.get(f); if (v && (f !== 'radiusKm' || q.get('near'))) params.set(f, v); }
  const path = isAdmin ? (tenantId ? `/v1/admin/tenants/${tenantId}/organizations?${params}` : null) : `/v1/organizations?${params}`;
  const { data, error, loading } = useApi<Result>(session, path);

  const apply = (extra: Record<string, string> = {}) => {
    const n = new URLSearchParams();
    for (const f of FIELDS) { const v = (extra[f] ?? draft[f] ?? '').trim(); if (v) n.set(f, v); }
    go(toUrl(n));
  };
  const page = (to: number) => { const n = new URLSearchParams(q); if (to > 0) n.set('offset', String(to)); else n.delete('offset'); go(toUrl(n)); };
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
        {FIELDS.map((f) => (
          <label key={f} className="field">
            <span>{LABEL[f]}</span>
            <input value={draft[f] ?? ''} placeholder={HINT[f]} inputMode={f === 'radiusKm' ? 'decimal' : undefined}
              onChange={(e) => setDraft((d) => ({ ...d, [f]: e.target.value }))} />
          </label>
        ))}
        <button className="btn btn-primary" type="submit">Tìm</button>
        <button className="btn" type="button" onClick={locate}>Quanh tôi</button>
        <button className="btn btn-quiet" type="button" onClick={() => go(toUrl(new URLSearchParams()))}>Xóa lọc</button>
      </form>
      {geoErr && <Notice kind="error">{geoErr}</Notice>}
      {error && <Notice kind="error">{error}</Notice>}
      {isAdmin && !tenantId && <Notice>Mở một tenant rồi chọn tab Tổ chức để xem dữ liệu.</Notice>}
      {path && loading && !data ? <Loading /> : path && data && (
        data.total === 0 ? <Notice>Không có tổ chức nào khớp. Thử bỏ bớt bộ lọc, hoặc nhập dữ liệu qua <code>POST /v2/organizations/import</code>.</Notice> : (
          <>
            <p className="muted" aria-live="polite">{data.total} tổ chức{data.total > PAGE && `, hiển thị ${offset + 1}–${offset + data.data.length}`}</p>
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
