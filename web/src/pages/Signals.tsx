import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { api, type Session, type Signal, type SignalStatus } from '../api';
import { ago, PACK_LABEL, SENTIMENT_LABEL, STATUS_LABEL, TOPIC_LABEL } from '../format';
import { useApi } from '../hooks';
import { go } from '../router';
import { Loading, Notice } from '../ui';
import { entityName, signalTitle, SignalReader, topicLabel } from '../components/SignalReader';
import { signalsChanged } from './Overview';

type Tab = 'unverified' | 'verified' | 'rejected' | 'all';
const TABS: { id: Tab; label: string }[] = [
  { id: 'unverified', label: 'Chưa xác minh' }, { id: 'verified', label: 'Đã xác nhận' },
  { id: 'rejected', label: 'Đã bác bỏ' }, { id: 'all', label: 'Tất cả' },
];
const POSTED: { v: string; label: string }[] = [{ v: '', label: 'Mọi lúc' }, { v: '24', label: '24 giờ' }, { v: '48', label: '48 giờ' }, { v: '168', label: '7 ngày' }];

/** Under this width the reading pane does not fit beside the list: open the signal as a page. */
const NARROW = '(max-width: 999px)';
const useNarrow = () => {
  const [n, setN] = useState(() => window.matchMedia(NARROW).matches);
  useEffect(() => { const m = window.matchMedia(NARROW); const f = () => setN(m.matches); m.addEventListener('change', f); return () => m.removeEventListener('change', f); }, []);
  return n;
};

export function Signals({ session, route }: { session: Session; route: string }) {
  const q = useMemo(() => new URLSearchParams(route.split('?')[1] ?? ''), [route]);
  const tab = (q.get('status') ?? 'unverified') as Tab;
  const posted = q.get('posted') ?? '';
  const filters = { pack: q.get('pack') ?? '', school: q.get('school') ?? '', topic: q.get('topic') ?? '' };
  const selParam = q.get('id');
  const narrow = useNarrow();

  const params = new URLSearchParams({ limit: '50' });
  if (tab !== 'all') params.set('status', tab);
  if (posted) params.set('postedWithinHours', posted);
  for (const [k, v] of Object.entries(filters)) if (v) params.set(k, v);
  const { data, error, loading } = useApi<{ data: Signal[]; nextCursor: string | null }>(session, `/v1/signals?${params}`);

  // Local copy so decisions update the list at once; extra pages append here.
  const [items, setItems] = useState<Signal[]>([]);
  const [next, setNext] = useState<string | null>(null);
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [version, setVersion] = useState(0);
  const { data: stats } = useApi<{ byStatus: Record<string, number> }>(session, `/v1/stats?v=${version}`);
  const [toast, setToast] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const listRef = useRef<HTMLDivElement>(null);
  useEffect(() => { if (data) { setItems(data.data); setNext(data.nextCursor); setPicked(new Set()); } }, [data]);

  const selected = items.find((s) => s.id === selParam) ?? (narrow ? undefined : items[0]);
  const setQ = (changes: Record<string, string | null>) => {
    const n = new URLSearchParams(q);
    for (const [k, v] of Object.entries(changes)) { if (!v) n.delete(k); else n.set(k, v); }
    go(`/signals?${n}`);
  };
  const select = useCallback((id: string) => {
    if (narrow) { go(`/signals/${id}`); return; }
    const n = new URLSearchParams(q); n.set('id', id); go(`/signals?${n}`);
    requestAnimationFrame(() => listRef.current?.querySelector<HTMLElement>(`[data-id="${id}"]`)?.scrollIntoView({ block: 'nearest' }));
  }, [narrow, q]);

  const say = (t: string) => { setToast(t); window.setTimeout(() => setToast((x) => (x === t ? null : x)), 4000); };

  /** Apply a decision locally: in a status tab the item leaves the list and the next one opens. */
  const applyLocal = useCallback((ids: string[], to: SignalStatus) => {
    setItems((cur) => {
      const leaves = tab !== 'all' && to !== tab;
      const idx = cur.findIndex((s) => s.id === selected?.id);
      const out = leaves ? cur.filter((s) => !ids.includes(s.id)) : cur.map((s) => (ids.includes(s.id) ? { ...s, status: to } : s));
      if (leaves && selected && ids.includes(selected.id)) {
        const nxt = out[Math.min(idx, out.length - 1)];
        const n = new URLSearchParams(q); if (nxt) n.set('id', nxt.id); else n.delete('id');
        go(`/signals?${n}`);
      }
      return out;
    });
    setVersion((v) => v + 1);
    signalsChanged();
  }, [tab, selected, q]);

  const decide = useCallback(async (id: string, to: SignalStatus, note?: string) => {
    await api(session, `/v1/signals/${id}`, { method: 'PATCH', body: { status: to, note } });
    applyLocal([id], to);
    say(`Đã chuyển sang “${STATUS_LABEL[to]}”.`);
  }, [session, applyLocal]);

  async function bulk(to: SignalStatus) {
    const ids = [...picked];
    setErr(null);
    try {
      const r = await api<{ changed: number }>(session, '/v1/signals/bulk', { method: 'POST', body: { ids, status: to } });
      applyLocal(ids, to); setPicked(new Set());
      say(`Đã chuyển ${r.changed} signal sang “${STATUS_LABEL[to]}”.`);
    } catch (e) { setErr((e as Error).message === "scope 'signals:write' required" ? 'Key này chỉ có quyền đọc.' : (e as Error).message); }
  }
  async function loadMore() {
    if (!next) return;
    const p = new URLSearchParams(params); p.set('cursor', next);
    const r = await api<{ data: Signal[]; nextCursor: string | null }>(session, `/v1/signals?${p}`);
    setItems((cur) => [...cur, ...r.data]); setNext(r.nextCursor);
  }

  // Keyboard: J/K or arrows move, V verify, R reject, X pick, Enter open as page. Ignored while typing.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement;
      if (e.metaKey || e.ctrlKey || e.altKey || t.closest('input, textarea, select, [contenteditable]')) return;
      const i = items.findIndex((s) => s.id === selected?.id);
      const k = e.key.toLowerCase();
      if ((k === 'j' || k === 'arrowdown') && i < items.length - 1) { e.preventDefault(); select(items[i + 1]!.id); }
      else if ((k === 'k' || k === 'arrowup') && i > 0) { e.preventDefault(); select(items[i - 1]!.id); }
      else if (k === 'v' && selected?.status === 'unverified') { e.preventDefault(); void decide(selected.id, 'verified').catch((x) => setErr((x as Error).message)); }
      else if (k === 'r' && selected?.status === 'unverified') { e.preventDefault(); void decide(selected.id, 'rejected').catch((x) => setErr((x as Error).message)); }
      else if (k === 'x' && selected) { e.preventDefault(); setPicked((p) => { const n = new Set(p); n.has(selected.id) ? n.delete(selected.id) : n.add(selected.id); return n; }); }
      else if (k === 'enter' && selected && t === document.body) { e.preventDefault(); go(`/signals/${selected.id}`); }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [items, selected, select, decide]);

  const count = (t: Tab) => (t === 'all' ? Object.values(stats?.byStatus ?? {}).reduce((a, b) => a + b, 0) : stats?.byStatus[t] ?? 0);
  const chips = [
    filters.pack && { k: 'pack', label: PACK_LABEL[filters.pack] ?? filters.pack },
    filters.school && { k: 'school', label: items[0] ? (entityName(items[0]) ?? filters.school) : filters.school },
    filters.topic && { k: 'topic', label: items[0] ? topicLabel(items[0], filters.topic) : (TOPIC_LABEL[filters.topic] ?? filters.topic) },
  ].filter(Boolean) as { k: string; label: string }[];

  return (
    <div className="inbox">
      <div className="inbox-bar">
        <h1 className="sr-only">Signal</h1>
        <div className="tabs" role="tablist" aria-label="Trạng thái">
          {TABS.map((t) => (
            <button key={t.id} role="tab" aria-selected={tab === t.id} onClick={() => setQ({ status: t.id === 'unverified' ? null : t.id, id: null })}>
              {t.label} <span className="tab-n">{count(t.id)}</span>
            </button>
          ))}
        </div>
        <label className="posted"><span className="sr-only">Thời gian đăng</span>
          <select value={posted} onChange={(e) => setQ({ posted: e.target.value || null, id: null })}>
            {POSTED.map((p) => <option key={p.v} value={p.v}>{p.v ? `Đăng trong ${p.label}` : 'Đăng mọi lúc'}</option>)}
          </select>
        </label>
        {chips.map((c) => <button key={c.k} className="chip" onClick={() => setQ({ [c.k]: null, id: null })}>{c.label} <span aria-label="Bỏ lọc">×</span></button>)}
        {!narrow && <p className="shortcuts" aria-label="Phím tắt"><kbd>J</kbd> <kbd>K</kbd> chuyển tin, <kbd>V</kbd> xác nhận, <kbd>R</kbd> bác bỏ, <kbd>X</kbd> chọn</p>}
      </div>
      {err && <Notice kind="error">{err}</Notice>}
      {toast && <p className="toast" role="status">{toast}</p>}

      <div className="inbox-cols">
        <div className="inbox-list" ref={listRef}>
          {picked.size > 0 && (
            <div className="bulkbar" role="region" aria-label="Thao tác hàng loạt">
              <span>Đã chọn {picked.size}</span>
              <button className="btn btn-small btn-primary" onClick={() => bulk('verified')}>Xác nhận</button>
              <button className="btn btn-small" onClick={() => bulk('rejected')}>Bác bỏ</button>
              <button className="btn btn-small btn-quiet" onClick={() => setPicked(new Set())}>Bỏ chọn</button>
            </div>
          )}
          {loading && !data ? <Loading /> : error ? <Notice kind="error">{error}</Notice> : items.length === 0 ? (
            <p className="empty-note">{tab === 'unverified' ? 'Không còn signal nào chờ xác minh.' : 'Không có signal nào khớp bộ lọc.'}</p>
          ) : items.map((s) => {
            const ent = entityName(s);
            const topics = Array.isArray(s.payload.topics) ? (s.payload.topics as string[]).map((t) => topicLabel(s, t)) : [];
            const on = s.id === selected?.id;
            return (
              <div key={s.id} data-id={s.id} className={`sig-card${on ? ' on' : ''}${picked.has(s.id) ? ' picked' : ''}`}>
                <input type="checkbox" aria-label={`Chọn: ${signalTitle(s)}`} checked={picked.has(s.id)}
                  onChange={() => setPicked((p) => { const n = new Set(p); n.has(s.id) ? n.delete(s.id) : n.add(s.id); return n; })} />
                <button className="sig-open" aria-current={on ? 'true' : undefined} onClick={() => select(s.id)}>
                  <span className="sig-meta"><span>{ent && <strong>{ent}</strong>}{ent && topics.length ? ', ' : ''}{topics.slice(0, 2).join(', ') || (PACK_LABEL[s.pack_id] ?? s.pack_id)}</span><span>{ago(s.event_at ?? s.first_seen_at)}</span></span>
                  <span className="sig-title serif">{signalTitle(s)}</span>
                  <span className="sig-foot">
                    <span className={`status-${s.status}`}>{STATUS_LABEL[s.status]}</span>
                    {s.payload.sentiment === 'negative' && <span className="sent-neg">{SENTIMENT_LABEL.negative}</span>}
                    {s.payload.sentiment === 'positive' && <span className="sent-pos">{SENTIMENT_LABEL.positive}</span>}
                    {s.occurrence_count > 1 && <span className="muted">{s.occurrence_count} nguồn</span>}
                  </span>
                </button>
              </div>
            );
          })}
          {next && <button className="btn load-more" onClick={loadMore}>Tải thêm</button>}
        </div>
        {!narrow && (
          <div className="inbox-pane">
            {selected ? <SignalReader session={session} id={selected.id} decide={decide} version={version} />
              : !loading && <p className="empty-note">Chọn một signal để đọc.</p>}
          </div>
        )}
      </div>
    </div>
  );
}
