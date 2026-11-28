import { useState, type FormEvent } from 'react';
import { api, type Mode, type Session } from '../api';
import { Segmented } from '../ui';

// Admin is reachable only through the private path (IAP tunnel → localhost); the
// public domain refuses /v1/admin, so the console does not offer it there.
const ADMIN_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

export function Login({ onLogin }: { onLogin: (s: Session) => void }) {
  const adminAvailable = ADMIN_HOSTS.has(location.hostname);
  const [mode, setMode] = useState<Mode>('tenant');
  const [secret, setSecret] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    const s: Session = { mode, secret: secret.trim(), label: '' };
    try {
      if (mode === 'tenant') {
        const me = await api<{ tenant: { name: string; slug: string } }>(s, '/v1/me');
        s.label = me.tenant.name;
      } else {
        await api(s, '/v1/admin/tenants');
        s.label = 'Quản trị';
      }
      onLogin(s);
    } catch (err) {
      setError(mode === 'tenant'
        ? 'API key không hợp lệ hoặc đã bị thu hồi. Kiểm tra lại key của tenant.'
        : 'Admin token không đúng, hoặc admin API chỉ mở trong mạng nội bộ.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <main className="login">
      <div className="login-mark" aria-hidden="true"><span /><span /><span /></div>
      <h1>OIG Console</h1>
      <p className="login-lede">Thông tin từ nguồn bên ngoài, kèm bằng chứng cho từng dòng.</p>
      <form onSubmit={submit} className="login-form">
        {adminAvailable && (
          <Segmented label="Vai trò" value={mode} onChange={setMode}
            options={[{ value: 'tenant', label: 'Tenant' }, { value: 'admin', label: 'Quản trị' }]} />
        )}
        <label className="field">
          <span>{mode === 'tenant' ? 'API key của tenant' : 'Admin token'}</span>
          <input type="password" autoComplete="off" spellCheck={false} required value={secret}
            onChange={(e) => setSecret(e.target.value)}
            placeholder={mode === 'tenant' ? 'oig_xxxxxxxx_…' : '64 ký tự hex'} />
        </label>
        {error && <p className="form-error" role="alert">{error}</p>}
        <button className="btn btn-primary" disabled={busy || !secret.trim()}>{busy ? 'Đang kiểm tra…' : 'Đăng nhập'}</button>
        <p className="muted small">Key chỉ được giữ trong tab này và bị xoá khi bạn đóng tab.</p>
        {!adminAvailable && <p className="muted small">Phần quản trị chỉ mở qua đường truy cập nội bộ.</p>}
      </form>
    </main>
  );
}
