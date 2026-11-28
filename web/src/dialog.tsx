import { useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';

/**
 * Promise-based dialogs replacing window.confirm / prompt / alert. Built on the
 * native <dialog> (modal focus, Esc, backdrop, screen-reader semantics).
 * Mount <DialogHost /> once; call confirmDialog / promptDialog anywhere.
 */

interface Base { title: string; body?: ReactNode; confirmLabel?: string; cancelLabel?: string | null; tone?: 'primary' | 'danger' }
interface PromptOpts extends Base { label: string; defaultValue?: string; placeholder?: string; inputMode?: 'text' | 'numeric'; help?: ReactNode;
  /** Return an error message to keep the dialog open. */ validate?: (v: string) => string | null }
type Req = { kind: 'confirm'; opts: Base; done: (v: boolean) => void } | { kind: 'prompt'; opts: PromptOpts; done: (v: string | null) => void };

let push: ((r: Req) => void) | null = null;
const queue: Req[] = [];
const open = (r: Req) => (push ? push(r) : queue.push(r));

export const confirmDialog = (opts: Base) => new Promise<boolean>((done) => open({ kind: 'confirm', opts, done }));
export const alertDialog = (opts: Omit<Base, 'cancelLabel'>) => confirmDialog({ confirmLabel: 'Đóng', ...opts, cancelLabel: null }).then(() => undefined);
export const promptDialog = (opts: PromptOpts) => new Promise<string | null>((done) => open({ kind: 'prompt', opts, done }));

export function DialogHost() {
  const [req, setReq] = useState<Req | null>(null);
  const [value, setValue] = useState('');
  const [err, setErr] = useState<string | null>(null);
  const ref = useRef<HTMLDialogElement>(null);

  useEffect(() => {
    push = (r) => setReq((cur) => (cur ? (queue.push(r), cur) : r));
    const first = queue.shift();
    if (first) setReq(first);
    return () => { push = null; };
  }, []);
  useEffect(() => {
    if (!req) return;
    setValue(req.kind === 'prompt' ? req.opts.defaultValue ?? '' : '');
    setErr(null);
    if (!ref.current?.open) ref.current?.showModal();
  }, [req]);

  function close(result: boolean | string | null) {
    if (!req) return;
    ref.current?.close();
    if (req.kind === 'confirm') req.done(result === true);
    else req.done(typeof result === 'string' ? result : null);
    setReq(queue.shift() ?? null);
  }
  function submit(e: FormEvent) {
    e.preventDefault();
    if (req?.kind === 'prompt') {
      const msg = req.opts.validate?.(value) ?? null;
      if (msg) { setErr(msg); return; }
      close(value);
    } else close(true);
  }

  const o = req?.opts;
  return (
    <dialog ref={ref} className="dlg" aria-labelledby="dlg-title" onCancel={(e) => { e.preventDefault(); close(req?.kind === 'confirm' ? false : null); }}>
      {req && o && (
        <form method="dialog" onSubmit={submit}>
          <h2 id="dlg-title">{o.title}</h2>
          {o.body && <div className="dlg-body">{o.body}</div>}
          {req.kind === 'prompt' && (
            <label className="field">
              <span>{req.opts.label}</span>
              <input autoFocus value={value} inputMode={req.opts.inputMode} placeholder={req.opts.placeholder}
                aria-invalid={!!err} onChange={(e) => { setValue(e.target.value); setErr(null); }} />
              {req.opts.help && <small className="muted">{req.opts.help}</small>}
            </label>
          )}
          {err && <p className="form-error" role="alert">{err}</p>}
          <div className="dlg-actions">
            {o.cancelLabel !== null && <button type="button" className="btn" onClick={() => close(req.kind === 'confirm' ? false : null)}>{o.cancelLabel ?? 'Huỷ'}</button>}
            <button type="submit" className={`btn ${o.tone === 'danger' ? 'btn-danger' : 'btn-primary'}`} autoFocus={req.kind === 'confirm'}>{o.confirmLabel ?? 'Đồng ý'}</button>
          </div>
        </form>
      )}
    </dialog>
  );
}
