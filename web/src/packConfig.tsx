import type { Catalog } from './pages/SourceNew';

export function PackConfigFields({ fields, value, onChange }: {
  fields: Catalog['packs'][number]['configFields']; value: Record<string, unknown>; onChange: (v: Record<string, unknown>) => void;
}) {
  return (
    <>
      {fields.map((f) => (
        <label key={f.name} className="field field-wide">
          <span>{f.label}</span>
          {f.type === 'lines' ? (
            <textarea rows={3} value={Array.isArray(value[f.name]) ? (value[f.name] as string[]).join('\n') : ''}
              onChange={(e) => {
                const lines = e.target.value.split('\n').map((l) => l.trim());
                onChange({ ...value, [f.name]: lines.some(Boolean) ? lines : undefined });
              }} />
          ) : (
            <input type={f.type === 'number' ? 'number' : 'text'} value={String(value[f.name] ?? '')}
              onChange={(e) => onChange({ ...value, [f.name]: f.type === 'number' ? Number(e.target.value) : e.target.value })} />
          )}
          {f.help && <small className="muted">{f.help}</small>}
        </label>
      ))}
    </>
  );
}

export const clean = (v: Record<string, unknown>) =>
  Object.fromEntries(Object.entries(v).map(([k, x]) => [k, Array.isArray(x) ? x.filter(Boolean) : x]).filter(([, x]) => x !== undefined && !(Array.isArray(x) && x.length === 0)));

