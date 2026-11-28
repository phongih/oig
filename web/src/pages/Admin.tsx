import { Fragment, useMemo, useState, type FormEvent } from 'react';
import { api, downloadFile, type Session } from '../api';
import { ago, hostOf, when } from '../format';
import { useApi } from '../hooks';
import { Loading, Notice, PageHead, SectorOptions, Segmented } from '../ui';

// ── Sources ─────────────────────────────────────────────────

interface SourceRow {
  id: string; kind: string; category: string; sector: string | null; name: string; url: string; enabled: boolean;
  fetch_interval_minutes: number; last_fetched_at: string | null; last_http_status: number | null;
  documents: string; subscribers: string; last_decision: string | null; last_reason: string | null; last_decision_at: string | null;
}

const NO_SECTOR = 'Chưa phân ngành';
const collator = new Intl.Collator('vi', { sensitivity: 'base' });

/** Groups sources by sector: named sectors A→Z (Vietnamese order), unassigned last. */
function bySector(rows: SourceRow[]) {
  const m = new Map<string, SourceRow[]>();
  for (const r of rows) {
    const k = r.sector ?? '';
    m.set(k, [...(m.get(k) ?? []), r]);
  }
  return [...m.entries()]
    .sort(([a], [b]) => (a === '' ? 1 : b === '' ? -1 : collator.compare(a, b)))
    .map(([key, items]) => ({ key, label: key || NO_SECTOR, items: items.sort((x, y) => collator.compare(x.name, y.name)) }));
}

function health(s: SourceRow): { tone: 'ok' | 'warn' | 'bad' | 'idle'; text: string } {
  if (!s.enabled) return { tone: 'idle', text: 'Tạm dừng' };
  if (!s.last_decision) return { tone: 'idle', text: 'Chưa chạy' };
  if (s.last_decision === 'deny') {
    if (s.last_reason?.startsWith('rate_limit')) return { tone: 'warn', text: 'Đang chờ lượt (rate limit)' };
    if (s.last_reason?.startsWith('config:')) return { tone: 'warn', text: 'Thiếu cấu hình' };
    return { tone: 'bad', text: 'Bị chặn' };
  }
  if (s.last_http_status && s.last_http_status >= 400) return { tone: 'bad', text: `HTTP ${s.last_http_status}` };
  return { tone: 'ok', text: 'Hoạt động' };
}

export function AdminSources({ session }: { session: Session }) {
  const { data, error, loading, reload } = useApi<{ data: SourceRow[] }>(session, '/v1/admin/sources');
  const { data: tenants } = useApi<{ data: TenantRow[] }>(session, '/v1/admin/tenants');
  const { data: catalog } = useApi<{ packs: { id: string }[] }>(session, '/v1/admin/catalog');
  const [msg, setMsg] = useState<string | null>(null);
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [target, setTarget] = useState({ tenantId: '', packId: 'education' });
  const [sectorFilter, setSectorFilter] = useState<string>('*');
  const [sectorInput, setSectorInput] = useState('');
  const pick = (id: string) => { const n = new Set(picked); n.has(id) ? n.delete(id) : n.add(id); setPicked(n); };
  const pickMany = (ids: string[], on: boolean) => { const n = new Set(picked); ids.forEach((i) => (on ? n.add(i) : n.delete(i))); setPicked(n); };

  const all = data?.data ?? [];
  const groups = useMemo(() => bySector(all), [all]);
  const sectors = groups.filter((g) => g.key).map((g) => g.key);
  const shown = sectorFilter === '*' ? groups : groups.filter((g) => g.key === sectorFilter);
  const visibleIds = shown.flatMap((g) => g.items.map((s) => s.id));

  async function bulkSector(clear = false) {
    const sector = clear ? null : sectorInput;
    try {
      const r = await api<{ changed: number; sector: string | null }>(session, '/v1/admin/sources/bulk', { method: 'POST', body: { sourceIds: [...picked], sector } });
      setMsg(r.sector ? `Đã xếp ${r.changed} nguồn vào ngành “${r.sector}”.` : `Đã bỏ ngành của ${r.changed} nguồn.`);
      setPicked(new Set()); setSectorInput(''); reload();
    } catch (e) { setMsg((e as Error).message); }
  }

  async function bulkAssign() {
    try {
      const r = await api<{ changed: number }>(session, `/v1/admin/tenants/${target.tenantId}/subscriptions/bulk`, { method: 'POST', body: { action: 'add', sourceIds: [...picked], packId: target.packId } });
      const tn = tenants?.data.find((t) => t.id === target.tenantId)?.name;
      setMsg(`Đã gắn ${r.changed} nguồn cho ${tn} (${PACK_NAME[target.packId] ?? target.packId}). Cấu hình Pack lấy từ trang của tenant.`);
      setPicked(new Set()); reload();
    } catch (e) { setMsg((e as Error).message); }
  }
  async function bulkEnable(enabled: boolean) {
    const r = await api<{ changed: number }>(session, '/v1/admin/sources/bulk', { method: 'POST', body: { sourceIds: [...picked], enabled } });
    setMsg(enabled ? `Đã bật lại ${r.changed} nguồn.` : `Đã tạm dừng ${r.changed} nguồn.`);
    setPicked(new Set()); reload();
  }

  async function exportSources(ids?: string[]) {
    try { await downloadFile(session, `/v1/admin/sources/export${ids ? `?ids=${ids.join(',')}` : ''}`, `oig-sources-${new Date().toISOString().slice(0, 10)}.json`); }
    catch (e) { setMsg((e as Error).message); }
  }
  async function collect(s: SourceRow) {
    setMsg(null);
    try {
      await api(session, `/v1/admin/sources/${s.id}/collect`, { method: 'POST' });
      setMsg(`Đã đưa “${s.name}” vào hàng đợi thu thập. Kết quả sẽ hiện sau vài giây khi bạn tải lại.`);
    } catch (e) { setMsg((e as Error).message); }
  }
  async function toggle(s: SourceRow) {
    await api(session, `/v1/admin/sources/${s.id}`, { method: 'PATCH', body: { enabled: !s.enabled } });
    reload();
  }

  if (loading && !data) return <Loading />;
  if (error) return <Notice kind="error">{error}</Notice>;
  return (
    <>
      <PageHead title="Nguồn">
        <button className="btn" onClick={reload}>Tải lại</button>
        <button className="btn" onClick={() => exportSources()}>Xuất</button>
        <a className="btn" href="#/admin/sources/import">Nhập từ file</a>
        <a className="btn btn-primary" href="#/admin/sources/new">Thêm nguồn</a>
      </PageHead>
      {msg && <Notice>{msg}</Notice>}
      {data?.data.length === 0 && <Notice>Chưa có nguồn nào. Bấm Thêm nguồn để bắt đầu.</Notice>}
      <SectorOptions id="sector-list" sectors={sectors} />
      {groups.length > 1 && (
        <nav className="sector-tabs" aria-label="Lọc theo ngành">
          <button className={sectorFilter === '*' ? 'on' : ''} aria-pressed={sectorFilter === '*'} onClick={() => setSectorFilter('*')}>
            Tất cả <span className="count">{all.length}</span>
          </button>
          {groups.map((g) => (
            <button key={g.key || '-'} className={sectorFilter === g.key ? 'on' : ''} aria-pressed={sectorFilter === g.key} onClick={() => setSectorFilter(g.key)}>
              {g.label} <span className="count">{g.items.length}</span>
            </button>
          ))}
        </nav>
      )}
      {picked.size > 0 && (
        <div className="bulkbar" role="region" aria-label="Thao tác hàng loạt">
          <span>Đã chọn {picked.size}</span>
          <select aria-label="Tenant" value={target.tenantId} onChange={(e) => setTarget({ ...target, tenantId: e.target.value })}>
            <option value="">Gắn cho tenant…</option>
            {tenants?.data.filter((t) => t.status !== 'suspended').map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}
          </select>
          <select aria-label="Domain Pack" value={target.packId} onChange={(e) => setTarget({ ...target, packId: e.target.value })}>
            {catalog?.packs.map((p) => <option key={p.id} value={p.id}>{PACK_NAME[p.id] ?? p.id}</option>)}
          </select>
          <button className="btn btn-small btn-primary" disabled={!target.tenantId} onClick={bulkAssign}>Gắn</button>
          <span className="bulkbar-sep" aria-hidden="true" />
          <input aria-label="Ngành" list="sector-list" placeholder="Xếp vào ngành…" value={sectorInput} maxLength={60}
            onChange={(e) => setSectorInput(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter' && sectorInput.trim()) bulkSector(); }} />
          <button className="btn btn-small btn-primary" disabled={!sectorInput.trim()} onClick={() => bulkSector()}>Xếp ngành</button>
          <button className="btn btn-small btn-quiet" onClick={() => bulkSector(true)}>Bỏ ngành</button>
          <span className="bulkbar-sep" aria-hidden="true" />
          <button className="btn btn-small" onClick={() => bulkEnable(false)}>Tạm dừng</button>
          <button className="btn btn-small" onClick={() => bulkEnable(true)}>Bật lại</button>
          <button className="btn btn-small" onClick={() => exportSources([...picked])}>Xuất</button>
          <button className="btn btn-small btn-quiet" onClick={() => setPicked(new Set())}>Bỏ chọn</button>
        </div>
      )}
      <table className="rows">
        <thead><tr>
          <th className="check"><input type="checkbox" aria-label="Chọn tất cả nguồn đang hiện" checked={visibleIds.length > 0 && visibleIds.every((i) => picked.has(i))}
            onChange={(e) => pickMany(visibleIds, e.target.checked)} /></th>
          <th>Nguồn</th><th>Tình trạng</th><th className="num">Tài liệu</th><th className="num">Tenant</th><th>Gần nhất</th><th><span className="sr-only">Thao tác</span></th></tr></thead>
        <tbody>
          {shown.map((g) => {
            const ids = g.items.map((s) => s.id);
            const allOn = ids.every((i) => picked.has(i));
            return (
              <Fragment key={g.key || '-'}>
                <tr className="group-row">
                  <td className="check"><input type="checkbox" aria-label={`Chọn cả ngành ${g.label}`} checked={allOn} onChange={() => pickMany(ids, !allOn)} /></td>
                  <th colSpan={6} scope="rowgroup">{g.label}<span className="count">{g.items.length} nguồn</span></th>
                </tr>
                {g.items.map((s) => {
                const h = health(s);
                return (
                  <tr key={s.id} className={picked.has(s.id) ? 'picked' : ''}>
                    <td className="check"><input type="checkbox" aria-label={`Chọn ${s.name}`} checked={picked.has(s.id)} onChange={() => pick(s.id)} /></td>
                    <td><a className="row-title" href={`#/admin/sources/${s.id}`}>{s.name}</a><span className="row-sub">{s.kind}, {s.category}, {hostOf(s.url)}, mỗi {s.fetch_interval_minutes} phút</span></td>
                    <td data-label="Tình trạng"><span className={`health health-${h.tone}`}>{h.text}</span>{s.last_reason && h.tone !== 'ok' && <span className="row-sub">{s.last_reason}</span>}</td>
                    <td data-label="Tài liệu" className="num">{Number(s.documents)}</td>
                    <td data-label="Tenant" className="num">{Number(s.subscribers)}</td>
                    <td data-label="Gần nhất" className="nowrap" title={s.last_decision_at ?? ''}>{ago(s.last_decision_at)}</td>
                    <td className="row-actions">
                      <button className="btn btn-small" onClick={() => collect(s)} disabled={!s.enabled}>Thu thập ngay</button>
                      <button className="btn btn-small btn-quiet" onClick={() => toggle(s)}>{s.enabled ? 'Tạm dừng' : 'Bật lại'}</button>
                    </td>
                  </tr>
                );
              })}
              </Fragment>
            );
          })}
        </tbody>
      </table>
    </>
  );
}

// ── Tenants ─────────────────────────────────────────────────

const PACK_NAME: Record<string, string> = { referral: 'Referral', education: 'Thị trường giáo dục', 'learning-market': 'Thị trường học tập' };

interface TenantRow { id: string; slug: string; name: string; status: string; created_at: string; llm_monthly_token_budget: number; active_keys: string; subscriptions: string; signals: string }

function OneTimeKey({ value, onDone }: { value: string; onDone: () => void }) {
  return (
    <div className="onetime" role="alert">
      <p><strong>API key mới.</strong> Key chỉ hiện một lần. Chép vào trình quản lý mật khẩu ngay.</p>
      <code className="key">{value}</code>
      <div className="actions">
        <button className="btn btn-primary" onClick={() => navigator.clipboard?.writeText(value)}>Chép key</button>
        <button className="btn" onClick={onDone}>Tôi đã lưu key</button>
      </div>
    </div>
  );
}

export function AdminTenants({ session }: { session: Session }) {
  const { data, error, loading, reload } = useApi<{ data: TenantRow[] }>(session, '/v1/admin/tenants');
  const [newKey, setNewKey] = useState<string | null>(null);
  const [slug, setSlug] = useState('');
  const [name, setName] = useState('');
  const [err, setErr] = useState<string | null>(null);

  async function create(e: FormEvent) {
    e.preventDefault(); setErr(null);
    try {
      const r = await api<{ apiKey: string }>(session, '/v1/admin/tenants', { method: 'POST', body: { slug, name } });
      setNewKey(r.apiKey); setSlug(''); setName(''); reload();
    } catch (e2) { setErr((e2 as Error).message); }
  }
  async function issue(t: TenantRow) {
    const r = await api<{ apiKey: string }>(session, `/v1/admin/tenants/${t.id}/api-keys`, { method: 'POST', body: { label: 'console', scopes: ['signals:read', 'signals:write'] } });
    setNewKey(r.apiKey); reload();
  }
  async function revoke(t: TenantRow) {
    const prefix = prompt(`Thu hồi key của ${t.name}. Nhập 8 ký tự prefix (phần sau "oig_"):`)?.trim();
    if (!prefix) return;
    try { await api(session, `/v1/admin/tenants/${t.id}/api-keys/${prefix}/revoke`, { method: 'POST' }); reload(); }
    catch (e2) { alert((e2 as Error).message); }
  }
  async function budget(t: TenantRow) {
    const v = prompt(
      `Ngân sách token AI mỗi tháng cho ${t.name}.\nVí dụ: 2000000 (2 triệu token, khoảng vài trăm tài liệu). Nhập 0 để tắt AI.`,
      String(t.llm_monthly_token_budget),
    );
    if (v === null) return;
    const monthlyTokens = Number(v.replace(/\D/g, ''));
    if (!Number.isFinite(monthlyTokens)) return;
    if (monthlyTokens > 0 && monthlyTokens < 10_000 &&
        !confirm(`${monthlyTokens.toLocaleString('vi-VN')} token chỉ đủ cho dưới 5 tài liệu (mỗi tài liệu khoảng 2.000–3.000 token). Vẫn đặt mức này?`)) return;
    await api(session, `/v1/admin/tenants/${t.id}/llm-budget`, { method: 'PUT', body: { monthlyTokens } });
    reload();
  }

  if (loading && !data) return <Loading />;
  if (error) return <Notice kind="error">{error}</Notice>;
  return (
    <>
      <PageHead title="Tenant" />
      {newKey && <OneTimeKey value={newKey} onDone={() => setNewKey(null)} />}
      <table className="rows">
        <thead><tr><th>Tenant</th><th className="num">Key</th><th className="num">Nguồn</th><th className="num">Signal</th><th>Ngân sách AI</th><th><span className="sr-only">Thao tác</span></th></tr></thead>
        <tbody>
          {data?.data.map((t) => (
            <tr key={t.id}>
              <td><a className="row-title" href={`#/admin/tenants/${t.id}`}>{t.name}</a><span className="row-sub">{t.slug}{t.status === 'suspended' ? ', ' : ''}{t.status === 'suspended' && <span className="bad">ngừng hoạt động</span>}</span></td>
              <td data-label="Key" className="num">{Number(t.active_keys)}</td>
              <td data-label="Nguồn" className="num">{Number(t.subscriptions)}</td>
              <td data-label="Signal" className="num">{Number(t.signals)}</td>
              <td data-label="Ngân sách AI">{t.llm_monthly_token_budget > 0 ? `${t.llm_monthly_token_budget.toLocaleString('vi-VN')} token` : <span className="muted">Tắt</span>}</td>
              <td className="row-actions">
                <button className="btn btn-small" onClick={() => issue(t)}>Cấp key</button>
                <button className="btn btn-small btn-quiet" onClick={() => revoke(t)}>Thu hồi key</button>
                <button className="btn btn-small btn-quiet" onClick={() => budget(t)}>Ngân sách AI</button>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      <form className="inline-form" onSubmit={create}>
        <h2>Tạo tenant</h2>
        <label className="field"><span>Mã (slug)</span><input value={slug} onChange={(e) => setSlug(e.target.value.toLowerCase())} pattern="[a-z0-9][a-z0-9-]{1,62}" required placeholder="vd: sna" /></label>
        <label className="field"><span>Tên hiển thị</span><input value={name} onChange={(e) => setName(e.target.value)} required placeholder="vd: SNA Saigon South" /></label>
        <button className="btn btn-primary">Tạo tenant</button>
        {err && <p className="form-error" role="alert">{err}</p>}
      </form>
    </>
  );
}

// ── Audit ───────────────────────────────────────────────────

interface AuditRow { id: number; actor: string; action: string; target: string | null; decision: string | null; reason: string | null; at: string }

export function AdminAudit({ session }: { session: Session }) {
  const [filter, setFilter] = useState<'all' | 'deny'>('all');
  const { data, error, loading, reload } = useApi<{ data: AuditRow[] }>(session, '/v1/admin/audit?limit=300');
  if (loading && !data) return <Loading />;
  if (error) return <Notice kind="error">{error}</Notice>;
  const isWait = (r: AuditRow) => r.decision === 'deny' && (r.reason ?? '').startsWith('rate_limit');
  const rows = (data?.data ?? []).filter((r) => filter === 'all' || ((r.decision === 'deny' && !isWait(r)) || r.action === 'fetch.config_error'));
  return (
    <>
      <PageHead title="Audit hệ thống">
        <Segmented label="Lọc" value={filter} onChange={setFilter} options={[{ value: 'all', label: 'Tất cả' }, { value: 'deny', label: 'Chỉ bị chặn' }]} />
        <button className="btn" onClick={reload}>Tải lại</button>
      </PageHead>
      <table className="rows compact">
        <thead><tr><th>Lúc</th><th>Hành động</th><th>Quyết định</th><th>Đối tượng và lý do</th></tr></thead>
        <tbody>
          {rows.map((r) => (
            <tr key={r.id}>
              <td className="nowrap" title={r.at}>{when(r.at)}</td>
              <td>{r.action}<span className="row-sub">{r.actor}</span></td>
              <td data-label="Quyết định">{isWait(r) ? <span className="wait" title="Đợi đủ khoảng cách giữa hai request tới cùng một trang, rồi gửi lại">Chờ lượt</span>
                : r.decision ? <span className={r.decision === 'allow' ? 'ok' : 'bad'}>{r.decision === 'allow' ? 'Cho phép' : 'Từ chối'}</span>
                : r.action === 'fetch.config_error' ? <span className="bad">Thiếu cấu hình</span> : <span className="muted">—</span>}</td>
              <td className="wrap"><span className="row-title">{r.target}</span>{r.reason && <span className="row-sub">{r.reason}</span>}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </>
  );
}
