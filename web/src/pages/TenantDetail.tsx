import { useEffect, useMemo, useState } from 'react';
import { api, type Session } from '../api';
import { ago, hostOf, PACK_LABEL, when } from '../format';
import { useApi } from '../hooks';
import { clean, PackConfigFields } from '../packConfig';
import { Loading, Notice } from '../ui';
import type { Catalog } from './SourceNew';

interface Detail {
  tenant: { id: string; slug: string; name: string; status: 'active' | 'suspended'; created_at: string; llm_monthly_token_budget: number };
  keys: { key_prefix: string; label: string; scopes: string[]; created_at: string; last_used_at: string | null; revoked_at: string | null }[];
  subscriptions: { source_id: string; pack_id: string; pack_config: Record<string, unknown>; enabled: boolean; source_name: string; source_url: string; kind: string; source_enabled: boolean; last_fetched_at: string | null }[];
  packs: { pack_id: string; config: Record<string, unknown>; updated_at: string }[];
  signalsByPack: { pack_id: string; n: number }[];
  readiness?: { id: string; status: 'ok' | 'warn' | 'todo'; title: string; detail: string }[];
}
interface SourceRow { id: string; name: string; url: string; kind: string; enabled: boolean }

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

function PackSettings({ session, tenantId, pack, current, onSaved }: {
  session: Session; tenantId: string; pack: Catalog['packs'][number]; current: Record<string, unknown> | undefined; onSaved: (msg: string, ok: boolean) => void;
}) {
  const [value, setValue] = useState<Record<string, unknown>>(current ?? {});
  useEffect(() => setValue(current ?? {}), [current]);
  async function save() {
    try {
      await api(session, `/v1/admin/tenants/${tenantId}/packs/${pack.id}`, { method: 'PUT', body: { config: clean(value) } });
      onSaved(`Đã lưu cấu hình ${PACK_LABEL[pack.id] ?? pack.id}.`, true);
    } catch (e) { onSaved((e as Error).message, false); }
  }
  return (
    <div className="pack-settings">
      <h3>{PACK_LABEL[pack.id] ?? pack.id}</h3>
      <p className="muted small">{pack.description}</p>
      <div className="form-grid">
        <PackConfigFields fields={pack.configFields} value={value} onChange={setValue} />
        <div className="actions field-wide"><button className="btn btn-primary" onClick={save}>Lưu cấu hình chung</button></div>
      </div>
    </div>
  );
}

export function TenantDetail({ session, id }: { session: Session; id: string }) {
  const { data, error, loading, reload } = useApi<Detail>(session, `/v1/admin/tenants/${id}`);
  const { data: catalog } = useApi<Catalog>(session, '/v1/admin/catalog');
  const { data: allSources } = useApi<{ data: SourceRow[] }>(session, '/v1/admin/sources');
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [newKey, setNewKey] = useState<string | null>(null);
  const [addPack, setAddPack] = useState('education');
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [pickedSubs, setPickedSubs] = useState<Set<string>>(new Set());

  const say = (text: string, ok = true) => setMsg({ ok, text });
  const available = useMemo(() => {
    if (!data || !allSources) return [];
    const have = new Set(data.subscriptions.filter((s) => s.pack_id === addPack).map((s) => s.source_id));
    return allSources.data.filter((s) => !have.has(s.id));
  }, [data, allSources, addPack]);

  if (loading && !data) return <Loading />;
  if (error) return <Notice kind="error">{error === 'not found' ? 'Không tìm thấy tenant.' : error}</Notice>;
  if (!data) return null;
  const t = data.tenant;
  const suspended = t.status === 'suspended';

  async function setStatus(status: 'active' | 'suspended') {
    const q = status === 'suspended'
      ? `Ngừng hoạt động ${t.name}?\n\n• Mọi API key của tenant mất tác dụng ngay.\n• OIG ngừng thu thập và phân tích cho tenant này.\n• Signal, nguồn, cấu hình được giữ nguyên; có thể kích hoạt lại bất cứ lúc nào.`
      : `Kích hoạt lại ${t.name}? Các API key chưa bị thu hồi sẽ dùng lại được, và OIG tiếp tục thu thập.`;
    if (!confirm(q)) return;
    try { await api(session, `/v1/admin/tenants/${id}`, { method: 'PATCH', body: { status } }); say(status === 'suspended' ? 'Đã ngừng hoạt động tenant.' : 'Đã kích hoạt lại tenant.'); reload(); }
    catch (e) { say((e as Error).message, false); }
  }
  async function issue() {
    const r = await api<{ apiKey: string }>(session, `/v1/admin/tenants/${id}/api-keys`, { method: 'POST', body: { label: 'console', scopes: ['signals:read', 'signals:write'] } });
    setNewKey(r.apiKey); reload();
  }
  async function revoke(prefix: string) {
    if (!confirm(`Thu hồi key oig_${prefix}_…? Ai đang dùng key này sẽ bị đăng xuất ngay.`)) return;
    try { await api(session, `/v1/admin/tenants/${id}/api-keys/${prefix}/revoke`, { method: 'POST' }); say('Đã thu hồi key.'); reload(); }
    catch (e) { say((e as Error).message, false); }
  }
  async function bulk(action: 'add' | 'remove' | 'clear_override', sourceIds: string[], packId: string) {
    try {
      const r = await api<{ changed: number }>(session, `/v1/admin/tenants/${id}/subscriptions/bulk`, { method: 'POST', body: { action, sourceIds, packId } });
      say(action === 'add' ? `Đã gắn ${r.changed} nguồn.` : action === 'remove' ? `Đã gỡ ${r.changed} nguồn.` : `${r.changed} nguồn giờ dùng cấu hình chung.`);
      setPicked(new Set()); setPickedSubs(new Set()); reload();
    } catch (e) { say((e as Error).message, false); }
  }
  const toggle = (set: Set<string>, setter: (s: Set<string>) => void, k: string) => { const n = new Set(set); n.has(k) ? n.delete(k) : n.add(k); setter(n); };
  const subKey = (s: Detail['subscriptions'][number]) => `${s.source_id}|${s.pack_id}`;

  function selectedByPack() {
    const byPack = new Map<string, string[]>();
    for (const k of pickedSubs) { const [sid, pid] = k.split('|'); byPack.set(pid!, [...(byPack.get(pid!) ?? []), sid!]); }
    return byPack;
  }
  async function removeSelectedSubs() {
    if (!confirm(`Gỡ ${pickedSubs.size} nguồn khỏi ${t.name}? Signal đã có vẫn được giữ.`)) return;
    for (const [pid, ids] of selectedByPack()) await bulk('remove', ids, pid);
  }
  async function clearOverrides() {
    for (const [pid, ids] of selectedByPack()) await bulk('clear_override', ids, pid);
  }
  const overrideSummary = (cfg: Record<string, unknown>) =>
    Object.entries(cfg).map(([k, v]) => k === 'schools' && Array.isArray(v) ? `${v.length} trường` : k === 'patterns' && Array.isArray(v) ? `${v.length} pattern` : k).join(', ');

  return (
    <>
      <p className="crumb"><a href="#/admin/tenants">Tenant</a></p>
      <header className="detail-head">
        <h1 className="detail-title">{t.name}</h1>
        <div className="detail-meta">
          <span className={suspended ? 'bad' : 'ok'}>{suspended ? 'Ngừng hoạt động' : 'Đang hoạt động'}</span>
          <span>{t.slug}</span>
          <span>Tạo {when(t.created_at)}</span>
          <span>{data.signalsByPack.reduce((a, b) => a + b.n, 0)} signal</span>
          <span>Ngân sách AI {t.llm_monthly_token_budget > 0 ? `${t.llm_monthly_token_budget.toLocaleString('vi-VN')} token/tháng` : 'tắt'}</span>
        </div>
        <p className="muted small">{t.id}</p>
      </header>
      {suspended && <Notice kind="error">Tenant đang ngừng hoạt động: API key không dùng được và OIG không thu thập cho tenant này. Dữ liệu vẫn được giữ.</Notice>}
      {msg && <Notice kind={msg.ok ? 'info' : 'error'}>{msg.text}</Notice>}
      {newKey && <OneTimeKey value={newKey} onDone={() => setNewKey(null)} />}
      {data.readiness && data.readiness.length > 0 && <Readiness checks={data.readiness} />}

      <div className="actions">
        {suspended
          ? <button className="btn btn-primary" onClick={() => setStatus('active')}>Kích hoạt lại</button>
          : <button className="btn" onClick={() => setStatus('suspended')}>Ngừng hoạt động</button>}
        <button className="btn" onClick={issue} disabled={suspended}>Cấp key</button>
      </div>

      <section aria-labelledby="packs-h">
        <h2 id="packs-h">Cấu hình Domain Pack</h2>
        <p className="muted">Áp dụng cho mọi nguồn của tenant gắn với Pack đó, trừ các nguồn có cấu hình riêng. Để chuyển nguồn có cấu hình riêng sang dùng cấu hình chung, chọn chúng ở danh sách bên dưới rồi bấm “Bỏ cấu hình riêng”.</p>
        {catalog?.packs.filter((p) => p.configFields.length > 0).map((p) => (
          <PackSettings key={p.id} session={session} tenantId={id} pack={p}
            current={data.packs.find((x) => x.pack_id === p.id)?.config}
            onSaved={(text, ok) => { say(text, ok); if (ok) reload(); }} />
        ))}
      </section>

      <section aria-labelledby="subs-h">
        <h2 id="subs-h">Nguồn đang gắn ({data.subscriptions.length})</h2>
        {data.subscriptions.length === 0 ? <p className="muted">Chưa có nguồn nào.</p> : (
          <>
            {pickedSubs.size > 0 && (
              <div className="bulkbar" role="region" aria-label="Thao tác hàng loạt">
                <span>Đã chọn {pickedSubs.size}</span>
                <button className="btn btn-small" onClick={clearOverrides}>Bỏ cấu hình riêng</button>
                <button className="btn btn-small" onClick={removeSelectedSubs}>Gỡ khỏi tenant</button>
                <button className="btn btn-small btn-quiet" onClick={() => setPickedSubs(new Set())}>Bỏ chọn</button>
              </div>
            )}
            <table className="rows">
              <thead><tr>
                <th className="check"><input type="checkbox" aria-label="Chọn tất cả"
                  checked={pickedSubs.size === data.subscriptions.length}
                  onChange={(e) => setPickedSubs(e.target.checked ? new Set(data.subscriptions.map(subKey)) : new Set())} /></th>
                <th>Nguồn</th><th>Pack</th><th>Cấu hình</th><th>Thu thập gần nhất</th>
              </tr></thead>
              <tbody>
                {data.subscriptions.map((s) => (
                  <tr key={subKey(s)}>
                    <td className="check"><input type="checkbox" aria-label={`Chọn ${s.source_name}`} checked={pickedSubs.has(subKey(s))} onChange={() => toggle(pickedSubs, setPickedSubs, subKey(s))} /></td>
                    <td><a className="row-title" href={`#/admin/sources/${s.source_id}`}>{s.source_name}</a><span className="row-sub">{s.kind}, {hostOf(s.source_url)}{!s.source_enabled && ', nguồn đang tạm dừng'}</span></td>
                    <td data-label="Pack">{PACK_LABEL[s.pack_id] ?? s.pack_id}</td>
                    <td data-label="Cấu hình">{Object.keys(s.pack_config).length
                      ? <span className="wait" title={JSON.stringify(s.pack_config)}>Riêng: {overrideSummary(s.pack_config)}</span>
                      : <span className="muted">Dùng cấu hình chung</span>}</td>
                    <td data-label="Thu thập gần nhất" className="nowrap">{ago(s.last_fetched_at)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </>
        )}
      </section>

      <section aria-labelledby="add-h">
        <h2 id="add-h">Gắn thêm nguồn</h2>
        <div className="form-grid">
          <label className="field"><span>Domain Pack</span>
            <select value={addPack} onChange={(e) => { setAddPack(e.target.value); setPicked(new Set()); }}>
              {catalog?.packs.map((p) => <option key={p.id} value={p.id}>{PACK_LABEL[p.id] ?? p.id}</option>)}
            </select>
          </label>
        </div>
        {available.length === 0 ? <p className="muted">Mọi nguồn đã được gắn cho tenant này với Pack đã chọn.</p> : (
          <>
            <ul className="picklist">
              {available.map((s) => (
                <li key={s.id}>
                  <label>
                    <input type="checkbox" checked={picked.has(s.id)} onChange={() => toggle(picked, setPicked, s.id)} />
                    <span><span className="row-title">{s.name}</span><span className="row-sub">{s.kind}, {hostOf(s.url)}{!s.enabled && ', đang tạm dừng'}</span></span>
                  </label>
                </li>
              ))}
            </ul>
            <div className="actions">
              <button className="btn btn-primary" disabled={picked.size === 0} onClick={() => bulk('add', [...picked], addPack)}>Gắn {picked.size || ''} nguồn</button>
              <button className="btn btn-quiet" onClick={() => setPicked(new Set(available.map((s) => s.id)))}>Chọn tất cả</button>
            </div>
          </>
        )}
      </section>

      <section aria-labelledby="keys-h">
        <h2 id="keys-h">API key</h2>
        <table className="rows compact">
          <thead><tr><th>Key</th><th>Quyền</th><th>Tạo</th><th>Dùng gần nhất</th><th><span className="sr-only">Thao tác</span></th></tr></thead>
          <tbody>
            {data.keys.map((k) => (
              <tr key={k.key_prefix} className={k.revoked_at ? 'muted' : ''}>
                <td>oig_{k.key_prefix}_…<span className="row-sub">{k.label || 'không nhãn'}</span></td>
                <td data-label="Quyền">{k.scopes.includes('signals:write') ? 'Đọc và xử lý' : 'Chỉ đọc'}</td>
                <td data-label="Tạo" className="nowrap">{when(k.created_at)}</td>
                <td data-label="Dùng gần nhất" className="nowrap">{k.revoked_at ? `Thu hồi ${ago(k.revoked_at)}` : ago(k.last_used_at)}</td>
                <td className="row-actions">{!k.revoked_at && <button className="btn btn-small btn-quiet" onClick={() => revoke(k.key_prefix)}>Thu hồi</button>}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </section>
    </>
  );
}

const MARK = { ok: 'Xong', warn: 'Cần xem', todo: 'Chưa có' } as const;

/** What still stands between this tenant and useful signals. */
function Readiness({ checks }: { checks: NonNullable<Detail['readiness']> }) {
  const done = checks.filter((c) => c.status === 'ok').length;
  const open = checks.some((c) => c.status !== 'ok');
  return (
    <details className="readiness" open={open}>
      <summary>
        <span className="readiness-title">Mức sẵn sàng</span>
        <span className="progress"><span className="progress-track" aria-hidden="true"><span style={{ width: `${(done / checks.length) * 100}%` }} /></span>
          <span className="progress-text">{done}/{checks.length}</span></span>
      </summary>
      <ul>
        {checks.map((c) => (
          <li key={c.id} className={`ready-${c.status}`}>
            <span className={`ready-mark ready-mark-${c.status}`} aria-label={MARK[c.status]} title={MARK[c.status]} />
            <span><strong>{c.title}</strong><span className="row-sub">{c.detail}</span></span>
          </li>
        ))}
      </ul>
    </details>
  );
}
