import { useEffect, useMemo, useState, type FormEvent } from 'react';
import { api, downloadFile, type Session } from '../api';
import { ago, hostOf, when, PACK_LABEL } from '../format';
import { useApi } from '../hooks';
import { go } from '../router';
import { Loading, Notice, PageHead, SectorOptions } from '../ui';
import { confirmDialog } from '../dialog';

// ── Types ───────────────────────────────────────────────────

interface PRF { precision: number | null; recall: number | null; f1: number | null; tp: number; fp: number; fn: number }
interface Metrics {
  labelled: number;
  relevance: PRF & { accuracy: number | null };
  entity: { accuracy: number | null; n: number; confusions: { label: string; predicted: string; count: number }[] };
  topics: { micro: PRF; perTopic: Record<string, PRF> };
  sentiment: { accuracy: number | null; n: number };
  duplicates?: PRF & { events: number };
  errors?: number;
  llm?: { tokens: number; calls: number; cached: number; skipped: number };
}
interface Label { relevant: boolean; unsure?: boolean; entity: string | null; topics: string[]; sentiment: string | null; event?: string | null; note?: string }
interface Prediction { relevant: boolean; entity: string | null; topics: string[]; sentiment: string | null; method?: string }
interface Run { id: string; mode: 'rules' | 'llm'; pack_version: string; note: string | null; status: 'running' | 'done' | 'error'; items: number | null; metrics: Metrics | null; tokens: number; error: string | null; started_at: string; finished_at: string | null; predictions?: Record<string, Prediction> }
interface ItemRow { id: string; origin: string; source_name: string | null; source_kind: string; url: string | null; title: string | null; published_at: string | null; label: Label | null; excerpt: string }
interface Schema { entities: { id: string; name: string }[]; topics: { id: string; label: string }[]; sentiments: { id: string; label: string }[] }
interface SetDetail {
  set: { id: string; pack_id: string; name: string; sector: string | null; config: Record<string, unknown>; created_at: string };
  items: ItemRow[]; runs: Run[]; schema: Schema | null; packVersion: string; llmAvailable: boolean; maxTokens: number;
}
interface SetRow { id: string; pack_id: string; name: string; sector: string | null; items: number; labelled: number; last_mode: string | null; last_metrics: Metrics | null; last_run_at: string | null }

const pct = (v: number | null | undefined) => (v == null ? '–' : `${Math.round(v * 100)}%`);
const MODE = { rules: 'Quy tắc', llm: 'Có AI' } as const;
const TARGET = 100;

function delta(cur: number | null | undefined, prev: number | null | undefined) {
  if (cur == null || prev == null) return null;
  const d = Math.round((cur - prev) * 100);
  if (d === 0) return <span className="delta">±0</span>;
  return <span className={`delta ${d > 0 ? 'up' : 'down'}`}>{d > 0 ? '+' : '−'}{Math.abs(d)}</span>;
}

/** Same rule as the server's itemVerdict. */
function verdict(l: Label, p: Prediction) {
  const relevance = l.relevant === p.relevant;
  if (!(l.relevant && p.relevant)) return { relevance, entity: null as boolean | null, topics: null as number | null };
  const a = new Set(l.topics), b = new Set(p.topics);
  const inter = [...a].filter((t) => b.has(t)).length, union = new Set([...a, ...b]).size;
  return { relevance, entity: (l.entity ?? null) === (p.entity ?? null), topics: union ? inter / union : 1 };
}
const isRight = (l: Label, p: Prediction) => { const v = verdict(l, p); return v.relevance && v.entity !== false && (v.topics ?? 1) >= 0.5; };

// ── List of sets ────────────────────────────────────────────

export function EvalSets({ session }: { session: Session }) {
  const { data, error, loading, reload } = useApi<{ data: SetRow[] }>(session, '/v1/admin/eval/sets');
  const { data: packs } = useApi<{ data: { id: string }[] }>(session, '/v1/admin/eval/packs');
  const { data: tenants } = useApi<{ data: { id: string; name: string; status: string }[] }>(session, '/v1/admin/tenants');
  const { data: catalog } = useApi<{ sectors?: { name: string }[] }>(session, '/v1/admin/catalog');
  const [form, setForm] = useState({ name: '', packId: 'education', sector: '', fromTenantId: '' });
  const [err, setErr] = useState<string | null>(null);

  async function create(e: FormEvent) {
    e.preventDefault(); setErr(null);
    try {
      const r = await api<{ id: string }>(session, '/v1/admin/eval/sets', { method: 'POST', body: {
        name: form.name, packId: form.packId, sector: form.sector || undefined, fromTenantId: form.fromTenantId || undefined } });
      go(`/admin/eval/${r.id}`);
    } catch (e2) { setErr((e2 as Error).message); }
  }

  if (loading && !data) return <Loading />;
  if (error) return <Notice kind="error">{error}</Notice>;
  return (
    <>
      <PageHead title="Đánh giá chất lượng"><button className="btn" onClick={reload}>Tải lại</button></PageHead>
      <p className="lede">Mỗi bộ đánh giá là khoảng 100 tin thật do bạn gán nhãn đúng. Sau mỗi lần đổi quy tắc hoặc prompt, chạy lại bộ này để so điểm trước và sau.</p>
      {data?.data.length ? (
        <table className="rows">
          <thead><tr><th>Bộ đánh giá</th><th>Đã gán nhãn</th><th className="num">Liên quan (F1)</th><th className="num">Đúng đối tượng</th><th className="num">Chủ đề (F1)</th><th>Lần chạy gần nhất</th></tr></thead>
          <tbody>
            {data.data.map((s) => (
              <tr key={s.id}>
                <td><a className="row-title" href={`#/admin/eval/${s.id}`}>{s.name}</a><span className="row-sub">{PACK_LABEL[s.pack_id] ?? s.pack_id}{s.sector ? `, ngành ${s.sector}` : ''}</span></td>
                <td data-label="Đã gán nhãn"><Progress done={s.labelled} total={s.items} /></td>
                <td data-label="Liên quan" className="num">{pct(s.last_metrics?.relevance.f1)}</td>
                <td data-label="Đúng đối tượng" className="num">{pct(s.last_metrics?.entity.accuracy)}</td>
                <td data-label="Chủ đề" className="num">{pct(s.last_metrics?.topics.micro.f1)}</td>
                <td data-label="Lần chạy gần nhất">{s.last_run_at ? `${ago(s.last_run_at)}, ${MODE[s.last_mode as 'rules'] ?? s.last_mode}` : <span className="muted">Chưa chạy</span>}</td>
              </tr>
            ))}
          </tbody>
        </table>
      ) : <Notice>Chưa có bộ đánh giá nào. Tạo bộ đầu tiên bên dưới.</Notice>}

      <form className="inline-form" onSubmit={create}>
        <h2>Tạo bộ đánh giá</h2>
        <label className="field"><span>Tên</span><input required value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} placeholder="Ví dụ: Giáo dục, tháng 11/2026" /></label>
        <label className="field"><span>Domain Pack</span>
          <select value={form.packId} onChange={(e) => setForm({ ...form, packId: e.target.value })}>
            {packs?.data.map((p) => <option key={p.id} value={p.id}>{PACK_LABEL[p.id] ?? p.id}</option>)}
          </select></label>
        <label className="field"><span>Ngành (để lấy mẫu)</span><input list="eval-sectors" value={form.sector} onChange={(e) => setForm({ ...form, sector: e.target.value })} placeholder="Ví dụ: Giáo dục" />
          <SectorOptions id="eval-sectors" sectors={(catalog?.sectors ?? []).map((x) => x.name)} /></label>
        <label className="field"><span>Lấy danh sách đối tượng theo dõi từ tenant</span>
          <select value={form.fromTenantId} onChange={(e) => setForm({ ...form, fromTenantId: e.target.value })}>
            <option value="">Không lấy</option>
            {tenants?.data.map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}
          </select>
          <small className="muted">Danh sách được chép và giữ cố định trong bộ, để điểm các lần chạy so được với nhau.</small></label>
        <button className="btn btn-primary">Tạo bộ</button>
        {err && <p className="form-error" role="alert">{err}</p>}
      </form>
    </>
  );
}

function Progress({ done, total }: { done: number; total: number }) {
  return (
    <span className="progress">
      <span className="progress-track" aria-hidden="true"><span style={{ width: `${total ? (done / total) * 100 : 0}%` }} /></span>
      <span className="progress-text">{done}/{total} tin</span>
    </span>
  );
}

// ── One set ─────────────────────────────────────────────────

export function EvalSet({ session, id }: { session: Session; id: string }) {
  const { data, error, loading, reload } = useApi<SetDetail>(session, `/v1/admin/eval/sets/${id}`);
  const { data: catalog } = useApi<{ sectors?: { name: string; sources: number }[] }>(session, '/v1/admin/catalog');
  const [msg, setMsg] = useState<{ kind: 'info' | 'error'; text: string } | null>(null);
  const [sample, setSample] = useState({ sector: '', limit: 50, perSource: 10, days: 90 });
  const [manual, setManual] = useState({ sourceName: '', title: '', body: '', url: '' });
  const [note, setNote] = useState('');
  const [runs, setRuns] = useState<Record<string, Run>>({});
  const [compare, setCompare] = useState<string | null>(null);
  const [filter, setFilter] = useState<'all' | 'todo' | 'wrong'>('all');

  useEffect(() => { if (data?.set.sector && !sample.sector) setSample((s) => ({ ...s, sector: data.set.sector ?? '' })); }, [data?.set.sector]);

  const running = data?.runs.some((r) => r.status === 'running');
  useEffect(() => {
    if (!running) return;
    const t = setInterval(reload, 3000);
    return () => clearInterval(t);
  }, [running, reload]);

  useEffect(() => { if (!running) setMsg((m) => (m?.text.startsWith('Đang chạy') ? null : m)); }, [running]);
  const done = (data?.runs ?? []).filter((r) => r.status === 'done');
  const latest = done[0];
  // Predictions are only loaded for the runs we show item-level detail for.
  async function loadRun(runId: string) {
    if (runs[runId]?.predictions) return runs[runId]!;
    const r = await api<Run>(session, `/v1/admin/eval/runs/${runId}`);
    setRuns((m) => ({ ...m, [runId]: r }));
    return r;
  }
  useEffect(() => { if (latest) void loadRun(latest.id); }, [latest?.id]);

  const say = (kind: 'info' | 'error', text: string) => setMsg({ kind, text });
  async function doSample(e: FormEvent) {
    e.preventDefault();
    try {
      const r = await api<{ added: number }>(session, `/v1/admin/eval/sets/${id}/sample`, { method: 'POST', body: { ...sample, sector: sample.sector || undefined } });
      say('info', r.added ? `Đã thêm ${r.added} tin ngẫu nhiên.` : 'Không còn tin nào phù hợp để thêm. Thử mở rộng số ngày hoặc đổi ngành.');
      reload();
    } catch (e2) { say('error', (e2 as Error).message); }
  }
  async function doManual(e: FormEvent) {
    e.preventDefault();
    try {
      await api(session, `/v1/admin/eval/sets/${id}/items`, { method: 'POST', body: {
        body: manual.body, title: manual.title || undefined, url: manual.url || undefined, sourceName: manual.sourceName || undefined } });
      setManual({ ...manual, title: '', body: '', url: '' }); say('info', 'Đã thêm tin.'); reload();
    } catch (e2) { say('error', (e2 as Error).message); }
  }
  async function startRun(mode: 'rules' | 'llm') {
    if (mode === 'llm' && !(await confirmDialog({ title: `Chạy với AI cho ${data!.items.length} tin?`, confirmLabel: 'Chạy với AI',
      body: <p>Ước tính khoảng {(data!.items.length * 2500).toLocaleString('vi-VN')} token. Tin đã chạy trước đó với cùng prompt không tốn thêm. Không tính vào ngân sách của tenant.</p> }))) return;
    try {
      await api(session, `/v1/admin/eval/sets/${id}/runs`, { method: 'POST', body: { mode, note: note || undefined } });
      setNote(''); setMsg(mode === 'llm' ? { kind: 'info', text: 'Đang chạy với AI. Có thể mất vài phút; bảng bên dưới tự cập nhật.' } : null); reload();
    } catch (e2) { say('error', (e2 as Error).message); }
  }
  async function exportSet() {
    try { await downloadFile(session, `/v1/admin/eval/sets/${id}/export`, `oig-eval-${id.slice(0, 8)}.jsonl`); }
    catch (e) { say('error', (e as Error).message); }
  }
  async function remove() {
    if (!(await confirmDialog({ title: `Xoá bộ “${data!.set.name}”?`, tone: 'danger', confirmLabel: 'Xoá bộ',
      body: <p>Mọi nhãn và lần chạy sẽ bị xoá, không hoàn tác được. Có thể bấm Tải về trước để giữ bản sao.</p> }))) return;
    await api(session, `/v1/admin/eval/sets/${id}`, { method: 'DELETE' });
    go('/admin/eval');
  }

  const latestPred = latest ? runs[latest.id]?.predictions : undefined;
  const entityName = useMemo(() => Object.fromEntries((data?.schema?.entities ?? []).map((e) => [e.id, e.name])), [data?.schema]);
  const topicName = useMemo(() => Object.fromEntries((data?.schema?.topics ?? []).map((e) => [e.id, e.label])), [data?.schema]);

  if (loading && !data) return <Loading />;
  if (error || !data) return <Notice kind="error">{error ?? 'Không tải được'}</Notice>;
  const { set, items } = data;
  const labelled = items.filter((i) => i.label).length;
  const firstTodo = items.find((i) => !i.label);
  const shownItems = items.filter((i) =>
    filter === 'all' ? true : filter === 'todo' ? !i.label : !!(i.label && !i.label.unsure && latestPred?.[i.id] && !isRight(i.label, latestPred[i.id]!)));

  return (
    <>
      <p className="crumb"><a href="#/admin/eval">Đánh giá</a></p>
      <header className="detail-head">
        <h1 className="detail-title">{set.name}</h1>
        <div className="detail-meta">
          <span>{PACK_LABEL[set.pack_id] ?? set.pack_id} {data.packVersion}</span>
          {set.sector && <span>Ngành {set.sector}</span>}
          <span>{data.schema ? `${data.schema.entities.length - 1} đối tượng theo dõi` : ''}</span>
        </div>
      </header>
      {msg && <Notice kind={msg.kind}>{msg.text}</Notice>}

      <section className="eval-progress" aria-labelledby="lbl-h">
        <h2 id="lbl-h">Gán nhãn</h2>
        <p><Progress done={labelled} total={items.length} /> {items.length < TARGET && <span className="muted">Nên có khoảng {TARGET} tin, trải đều các nguồn.</span>}</p>
        <div className="actions">
          {firstTodo && <a className="btn btn-primary" href={`#/admin/eval/items/${firstTodo.id}`}>{labelled ? 'Gán tiếp' : 'Bắt đầu gán nhãn'}</a>}
          <button className="btn" onClick={exportSet}>Tải về (JSONL)</button>
          <button className="btn btn-quiet" onClick={remove}>Xoá bộ</button>
        </div>
      </section>

      <section aria-labelledby="run-h">
        <h2 id="run-h">Chạy và so sánh</h2>
        <div className="run-bar">
          <input aria-label="Ghi chú cho lần chạy" value={note} maxLength={500} onChange={(e) => setNote(e.target.value)} placeholder="Ghi chú: đã đổi gì (ví dụ: thêm từ khoá học phí)" />
          <button className="btn btn-primary" disabled={!labelled || !!running} onClick={() => startRun('rules')}>Chạy bằng quy tắc</button>
          <button className="btn" disabled={!labelled || !!running || !data.llmAvailable} onClick={() => startRun('llm')}
            title={data.llmAvailable ? undefined : 'Chưa cấu hình nhà cung cấp AI'}>Chạy với AI</button>
        </div>
        {data.runs.length > 0 && (
          <table className="rows runs">
            <thead><tr><th>Lần chạy</th><th className="num">Liên quan F1</th><th className="num">Đúng đối tượng</th><th className="num">Chủ đề F1</th><th className="num">Sắc thái</th><th className="num">Bắt trùng</th><th className="num">Token</th><th><span className="sr-only">Chi tiết</span></th></tr></thead>
            <tbody>
              {data.runs.map((r) => {
                const prev = done.find((p) => p.mode === r.mode && p.started_at < r.started_at);
                const m = r.metrics, pm = prev?.metrics;
                return (
                  <tr key={r.id} className={compare === r.id ? 'picked' : ''}>
                    <td><span className="row-title">{MODE[r.mode]}, {when(r.started_at)}</span>
                      <span className="row-sub">{r.status === 'running' ? 'Đang chạy…' : r.status === 'error' ? <span className="bad">Lỗi: {r.error}</span> : `${m?.labelled ?? 0} tin có nhãn, Pack ${r.pack_version}`}{r.note ? `. ${r.note}` : ''}</span></td>
                    <td data-label="Liên quan F1" className="num">{pct(m?.relevance.f1)} {delta(m?.relevance.f1, pm?.relevance.f1)}</td>
                    <td data-label="Đúng đối tượng" className="num">{pct(m?.entity.accuracy)} {delta(m?.entity.accuracy, pm?.entity.accuracy)}</td>
                    <td data-label="Chủ đề F1" className="num">{pct(m?.topics.micro.f1)} {delta(m?.topics.micro.f1, pm?.topics.micro.f1)}</td>
                    <td data-label="Sắc thái" className="num">{pct(m?.sentiment.accuracy)} {delta(m?.sentiment.accuracy, pm?.sentiment.accuracy)}</td>
                    <td data-label="Bắt trùng" className="num" title="Tỷ lệ cặp tin cùng sự kiện được nhận ra là trùng">{pct(m?.duplicates?.recall)}</td>
                    <td data-label="Token" className="num">{r.tokens ? r.tokens.toLocaleString('vi-VN') : '0'}</td>
                    <td className="row-actions">{r.status === 'done' && <button className="btn btn-small btn-quiet" onClick={() => setCompare(compare === r.id ? null : r.id)}>{compare === r.id ? 'Đóng' : 'Chi tiết'}</button>}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        )}
        {compare && <RunDetail run={data.runs.find((r) => r.id === compare)!} prev={done.find((p) => { const c = data.runs.find((r) => r.id === compare)!; return p.mode === c.mode && p.started_at < c.started_at; })}
          loadRun={loadRun} items={items} entityName={entityName} topicName={topicName} />}
      </section>

      <section aria-labelledby="items-h">
        <h2 id="items-h">Tin trong bộ</h2>
        <div className="sector-tabs" role="group" aria-label="Lọc tin">
          <button className={filter === 'all' ? 'on' : ''} aria-pressed={filter === 'all'} onClick={() => setFilter('all')}>Tất cả <span className="count">{items.length}</span></button>
          <button className={filter === 'todo' ? 'on' : ''} aria-pressed={filter === 'todo'} onClick={() => setFilter('todo')}>Chưa gán <span className="count">{items.length - labelled}</span></button>
          {latestPred && <button className={filter === 'wrong' ? 'on' : ''} aria-pressed={filter === 'wrong'} onClick={() => setFilter('wrong')}>Lần chạy gần nhất làm sai</button>}
        </div>
        <ul className="eval-items">
          {shownItems.map((i) => {
            const p = latestPred?.[i.id];
            const right = i.label && !i.label.unsure && p ? isRight(i.label, p) : null;
            return (
              <li key={i.id}>
                <a href={`#/admin/eval/items/${i.id}`}>
                  <span className={`mark ${!i.label ? 'todo' : i.label.unsure ? 'unsure' : right === false ? 'wrong' : right ? 'right' : 'done'}`}
                    title={!i.label ? 'Chưa gán nhãn' : i.label.unsure ? 'Không chắc (không tính điểm)' : right === false ? 'Lần chạy gần nhất làm sai' : 'Đã gán nhãn'} />
                  <span className="eval-item-title">{i.title || i.excerpt.slice(0, 90) || '(không tiêu đề)'}</span>
                  <span className="row-sub">{i.source_name}{i.url ? `, ${hostOf(i.url)}` : ''}{i.label ? `. Nhãn: ${!i.label.relevant ? 'không liên quan' : `${entityName[i.label.entity ?? ''] ?? '–'}; ${i.label.topics.map((t) => topicName[t] ?? t).join(', ') || 'không chủ đề'}`}` : ''}</span>
                </a>
              </li>
            );
          })}
        </ul>
      </section>

      <div className="two-col">
        <form className="inline-form" onSubmit={doSample}>
          <h2>Lấy mẫu tin thật</h2>
          <p className="muted small">Chọn ngẫu nhiên từ các tin đã thu thập, tối đa một số tin mỗi nguồn để không nguồn nào áp đảo. Nội dung được chép cố định vào bộ.</p>
          <label className="field"><span>Ngành</span><input list="eval-sectors-2" value={sample.sector} onChange={(e) => setSample({ ...sample, sector: e.target.value })} placeholder="Để trống: mọi nguồn" />
            <SectorOptions id="eval-sectors-2" sectors={(catalog?.sectors ?? []).map((x) => x.name)} /></label>
          <label className="field"><span>Số tin</span><input type="number" min={1} max={200} value={sample.limit} onChange={(e) => setSample({ ...sample, limit: Number(e.target.value) || 1 })} /></label>
          <label className="field"><span>Tối đa mỗi nguồn</span><input type="number" min={1} max={200} value={sample.perSource} onChange={(e) => setSample({ ...sample, perSource: Number(e.target.value) || 1 })} /></label>
          <label className="field"><span>Trong bao nhiêu ngày gần đây</span><input type="number" min={1} value={sample.days} onChange={(e) => setSample({ ...sample, days: Number(e.target.value) || 1 })} /></label>
          <button className="btn btn-primary">Lấy mẫu</button>
        </form>
        <form className="inline-form" onSubmit={doManual}>
          <h2>Thêm tin thủ công</h2>
          <p className="muted small">Dán một tin bạn đọc được, ví dụ bình luận của phụ huynh trong nhóm bạn tham gia. Chỉ dán nội dung cần thiết; bỏ tên và số điện thoại cá nhân.</p>
          <label className="field"><span>Nguồn</span><input value={manual.sourceName} onChange={(e) => setManual({ ...manual, sourceName: e.target.value })} placeholder="Ví dụ: Nhóm phụ huynh Q7" /></label>
          <label className="field"><span>Tiêu đề (không bắt buộc)</span><input value={manual.title} onChange={(e) => setManual({ ...manual, title: e.target.value })} /></label>
          <label className="field"><span>Nội dung</span><textarea required rows={5} value={manual.body} onChange={(e) => setManual({ ...manual, body: e.target.value })} /></label>
          <label className="field"><span>Địa chỉ (không bắt buộc)</span><input type="url" value={manual.url} onChange={(e) => setManual({ ...manual, url: e.target.value })} /></label>
          <button className="btn btn-primary">Thêm tin</button>
        </form>
      </div>
    </>
  );
}

function RunDetail({ run, prev, loadRun, items, entityName, topicName }: {
  run: Run; prev?: Run; loadRun: (id: string) => Promise<Run>; items: ItemRow[];
  entityName: Record<string, string>; topicName: Record<string, string>;
}) {
  const [cur, setCur] = useState<Run | null>(null);
  const [old, setOld] = useState<Run | null>(null);
  useEffect(() => { void loadRun(run.id).then(setCur); if (prev) void loadRun(prev.id).then(setOld); }, [run.id, prev?.id]);
  if (!cur?.predictions || !cur.metrics) return <Loading />;
  const m = cur.metrics;
  const changed = old?.predictions ? items.filter((i) => i.label && !i.label.unsure && old.predictions![i.id] && cur.predictions![i.id])
    .map((i) => ({ i, before: isRight(i.label!, old.predictions![i.id]!), after: isRight(i.label!, cur.predictions![i.id]!) }))
    .filter((x) => x.before !== x.after) : [];
  const name = (id: string) => (id === '—' ? 'không gán' : entityName[id] ?? id);
  return (
    <div className="run-detail">
      <dl className="facts">
        <dt>Liên quan</dt><dd>Bắt đúng {m.relevance.tp}, báo nhầm {m.relevance.fp}, bỏ sót {m.relevance.fn}. Độ chính xác {pct(m.relevance.precision)}, độ phủ {pct(m.relevance.recall)}.</dd>
        <dt>Đối tượng</dt><dd>{pct(m.entity.accuracy)} trên {m.entity.n} tin.{m.entity.confusions.length > 0 && <> Nhầm nhiều nhất: {m.entity.confusions.slice(0, 3).map((c) => `${name(c.label)} → ${name(c.predicted)} (${c.count})`).join('; ')}.</>}</dd>
        {m.duplicates && <><dt>Trùng lặp</dt><dd>{m.duplicates.events} sự kiện có từ 2 tin trở lên. Bắt được {m.duplicates.tp} cặp, bỏ sót {m.duplicates.fn}, gộp nhầm {m.duplicates.fp}.</dd></>}
        {m.llm && <><dt>AI</dt><dd>{m.llm.calls} lần gọi mới, {m.llm.cached} lấy từ bộ nhớ đệm{m.llm.skipped ? `, ${m.llm.skipped} bỏ qua vì vượt giới hạn token` : ''}.</dd></>}
        {!!m.errors && <><dt>Lỗi</dt><dd className="bad">{m.errors} tin xử lý lỗi (tính là không liên quan).</dd></>}
      </dl>
      <h3>Chủ đề</h3>
      <table className="rows compact">
        <thead><tr><th>Chủ đề</th><th className="num">F1</th><th className="num">Đúng</th><th className="num">Gán nhầm</th><th className="num">Bỏ sót</th></tr></thead>
        <tbody>{Object.entries(m.topics.perTopic).sort((a, b) => (a[1].f1 ?? 0) - (b[1].f1 ?? 0)).map(([t, v]) => (
          <tr key={t}><td>{topicName[t] ?? t}</td><td data-label="F1" className="num">{pct(v.f1)}</td><td data-label="Đúng" className="num">{v.tp}</td><td data-label="Gán nhầm" className="num">{v.fp}</td><td data-label="Bỏ sót" className="num">{v.fn}</td></tr>
        ))}</tbody>
      </table>
      {prev && (
        <>
          <h3>Thay đổi so với lần chạy trước cùng kiểu</h3>
          {changed.length === 0 ? <p className="muted">Không tin nào đổi từ đúng sang sai hoặc ngược lại.</p> : (
            <ul className="eval-items">
              {changed.map(({ i, after }) => (
                <li key={i.id}><a href={`#/admin/eval/items/${i.id}`}>
                  <span className={`mark ${after ? 'right' : 'wrong'}`} />
                  <span className="eval-item-title">{i.title || i.excerpt.slice(0, 90)}</span>
                  <span className="row-sub">{after ? 'Trước sai, nay đúng' : 'Trước đúng, nay sai'}</span>
                </a></li>
              ))}
            </ul>
          )}
        </>
      )}
    </div>
  );
}

// ── Labelling one item ──────────────────────────────────────

interface ItemDetail {
  item: ItemRow & { set_id: string; body_text: string; previous_body: string | null; label: Label | null };
  order: { id: string; labelled: boolean }[];
  events: { event: string; n: number }[];
}

export function EvalItem({ session, id }: { session: Session; id: string }) {
  const { data, error, loading } = useApi<ItemDetail>(session, `/v1/admin/eval/items/${id}`);
  const { data: set } = useApi<SetDetail>(session, data ? `/v1/admin/eval/sets/${data.item.set_id}` : null);
  const [l, setL] = useState<Label | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [showPrev, setShowPrev] = useState(false);

  useEffect(() => {
    if (data) setL(data.item.label ?? { relevant: true, entity: null, topics: [], sentiment: null, event: null });
  }, [data?.item.id]);

  if ((loading && !data) || !l) return <Loading />;
  if (error || !data) return <Notice kind="error">{error ?? 'Không tải được'}</Notice>;
  const { item, order } = data;
  const idx = order.findIndex((o) => o.id === id);
  const next = order.slice(idx + 1).find((o) => !o.labelled) ?? order.find((o) => !o.labelled && o.id !== id);
  const schema = set?.schema;

  async function save(goNext: boolean) {
    setErr(null);
    if (l!.relevant && !l!.unsure && !l!.entity) { setErr('Chọn tin này nói về ai (hoặc Thị trường chung).'); return; }
    try {
      await api(session, `/v1/admin/eval/items/${id}/label`, { method: 'PUT', body: l });
      go(goNext && next ? `/admin/eval/items/${next.id}` : `/admin/eval/${item.set_id}`);
    } catch (e) { setErr((e as Error).message); }
  }
  async function removeItem() {
    if (!(await confirmDialog({ title: 'Bỏ tin này khỏi bộ đánh giá?', body: <p>Nhãn của tin cũng bị bỏ.</p>, tone: 'danger', confirmLabel: 'Bỏ tin' }))) return;
    await api(session, `/v1/admin/eval/items/${id}`, { method: 'DELETE' });
    go(next ? `/admin/eval/items/${next.id}` : `/admin/eval/${item.set_id}`);
  }
  const toggleTopic = (t: string) => setL({ ...l, topics: l.topics.includes(t) ? l.topics.filter((x) => x !== t) : [...l.topics, t] });

  return (
    <div onKeyDown={(e) => { if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); void save(true); } }}>
      <p className="crumb"><a href={`#/admin/eval/${item.set_id}`}>{set?.set.name ?? 'Bộ đánh giá'}</a>, tin {idx + 1}/{order.length}</p>
      <div className="label-layout">
        <article className="label-doc">
          <h1 className="detail-title">{item.title || '(không tiêu đề)'}</h1>
          <p className="muted small">{item.source_name}{item.published_at ? `, ${when(item.published_at)}` : ''}{item.url && <>, <a href={item.url} target="_blank" rel="noreferrer noopener">mở bài gốc</a></>}</p>
          {item.previous_body != null && (
            <Notice>Đây là trang được theo dõi thay đổi. Hãy gán nhãn cho <strong>phần thay đổi</strong> so với phiên bản trước. <button className="btn btn-small btn-quiet" onClick={() => setShowPrev(!showPrev)}>{showPrev ? 'Ẩn' : 'Xem'} phiên bản trước</button></Notice>
          )}
          {showPrev && item.previous_body != null && <pre className="label-text prev">{item.previous_body}</pre>}
          <div className="label-text">{item.body_text}</div>
        </article>

        <aside className="label-form" aria-label="Nhãn">
          <fieldset>
            <legend>Tin có hữu ích cho phân tích không?</legend>
            <div className="choice-row">
              <button type="button" className={`choice ${l.relevant && !l.unsure ? 'on' : ''}`} aria-pressed={l.relevant && !l.unsure} onClick={() => setL({ ...l, relevant: true, unsure: false })}>Có</button>
              <button type="button" className={`choice ${!l.relevant && !l.unsure ? 'on' : ''}`} aria-pressed={!l.relevant && !l.unsure} onClick={() => setL({ ...l, relevant: false, unsure: false })}>Không</button>
              <button type="button" className={`choice ${l.unsure ? 'on' : ''}`} aria-pressed={!!l.unsure} onClick={() => setL({ ...l, unsure: true })}>Không chắc</button>
            </div>
            <small className="muted">“Không chắc” sẽ không được tính điểm.</small>
          </fieldset>

          {l.relevant && !l.unsure && schema && (
            <>
              <fieldset>
                <legend>Nói về ai</legend>
                <div className="radio-list">
                  {schema.entities.map((e) => (
                    <label key={e.id}><input type="radio" name="entity" checked={l.entity === e.id} onChange={() => setL({ ...l, entity: e.id })} /> {e.name}</label>
                  ))}
                </div>
              </fieldset>
              <fieldset>
                <legend>Chủ đề (chọn tất cả chủ đề tin thực sự nói tới)</legend>
                <div className="check-grid">
                  {schema.topics.map((t) => (
                    <label key={t.id}><input type="checkbox" checked={l.topics.includes(t.id)} onChange={() => toggleTopic(t.id)} /> {t.label}</label>
                  ))}
                </div>
              </fieldset>
              <fieldset>
                <legend>Sắc thái của người viết với đối tượng</legend>
                <div className="choice-row">
                  {schema.sentiments.map((s) => (
                    <button key={s.id} type="button" className={`choice ${l.sentiment === s.id ? 'on' : ''}`} aria-pressed={l.sentiment === s.id} onClick={() => setL({ ...l, sentiment: l.sentiment === s.id ? null : s.id })}>{s.label}</button>
                  ))}
                </div>
              </fieldset>
            </>
          )}

          <label className="field"><span>Sự kiện (để chấm khử trùng lặp)</span>
            <input list="eval-events" value={l.event ?? ''} maxLength={80} onChange={(e) => setL({ ...l, event: e.target.value })} placeholder="Ví dụ: ssis-hoc-phi-2027" />
            <datalist id="eval-events">{data.events.map((e) => <option key={e.event} value={e.event}>{`${e.n} tin`}</option>)}</datalist>
            <small className="muted">Đặt cùng một tên cho các tin đưa cùng một sự việc (dù ở báo khác). Tin riêng lẻ thì để trống.</small></label>
          <label className="field"><span>Ghi chú</span><input value={l.note ?? ''} maxLength={1000} onChange={(e) => setL({ ...l, note: e.target.value })} /></label>

          {err && <p className="form-error" role="alert">{err}</p>}
          <div className="actions">
            <button className="btn btn-primary" onClick={() => save(true)} title="Ctrl+Enter">{next ? 'Lưu và sang tin tiếp' : 'Lưu và xong'}</button>
            <button className="btn" onClick={() => save(false)}>Lưu</button>
            <button className="btn btn-quiet" onClick={removeItem}>Bỏ tin này</button>
          </div>
        </aside>
      </div>
    </div>
  );
}
