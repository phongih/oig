import type { ReactNode } from 'react';
import { STATUS_LABEL } from './format';

export function Status({ value }: { value: string }) {
  return (
    <span className={`status status-${value}`}>
      <span className="status-mark" aria-hidden="true" />
      {STATUS_LABEL[value] ?? value}
    </span>
  );
}

export function PageHead({ title, children }: { title: string; children?: ReactNode }) {
  return (
    <header className="page-head">
      <h1>{title}</h1>
      {children && <div className="page-head-aside">{children}</div>}
    </header>
  );
}

export function Notice({ kind = 'info', children }: { kind?: 'info' | 'error'; children: ReactNode }) {
  return <div className={`notice notice-${kind}`} role={kind === 'error' ? 'alert' : 'status'}>{children}</div>;
}

export function Loading() {
  return <p className="muted" aria-live="polite">Đang tải…</p>;
}

export function Segmented<T extends string>({ label, value, options, onChange }: {
  label: string; value: T; options: { value: T; label: string }[]; onChange: (v: T) => void;
}) {
  return (
    <div className="segmented" role="radiogroup" aria-label={label}>
      {options.map((o) => (
        <button key={o.value} type="button" role="radio" aria-checked={value === o.value}
          className={value === o.value ? 'on' : ''} onClick={() => onChange(o.value)}>
          {o.label}
        </button>
      ))}
    </div>
  );
}

/** Sector names already in use, for autocomplete. */
export function SectorOptions({ id, sectors }: { id: string; sectors: string[] }) {
  return <datalist id={id}>{sectors.map((x) => <option key={x} value={x} />)}</datalist>;
}
