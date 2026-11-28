import { useEffect, useState, type FormEvent } from 'react';
import { api, type Session } from '../api';

// The admin token works only on the private path (IAP tunnel → localhost).
const PRIVATE_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

const ERRORS: Record<string, string> = {
  not_allowed: 'Tài khoản Google này không có quyền quản trị OIG. Liên hệ người vận hành để được thêm vào danh sách.',
  state: 'Lượt đăng nhập đã hết hạn hoặc đã được dùng. Bấm đăng nhập lại.',
  invalid: 'Google không xác nhận được tài khoản (email chưa xác minh hoặc phiên không hợp lệ). Thử lại.',
  exchange: 'Không kết nối được với Google để hoàn tất đăng nhập. Thử lại sau ít phút.',
  cancelled: 'Đã huỷ đăng nhập.',
  expired: 'Phiên quản trị đã hết hạn (sau 2 giờ không dùng, hoặc 12 giờ kể từ khi đăng nhập). Đăng nhập lại.',
};

export function Login({ onLogin, route }: { onLogin: (s: Session) => void; route: string }) {
  const privatePath = PRIVATE_HOSTS.has(location.hostname);
  const [google, setGoogle] = useState<boolean | null>(null);
  const [showToken, setShowToken] = useState(false);
  const [key, setKey] = useState('');
  const [token, setToken] = useState('');
  const [error, setError] = useState<string | null>(() => ERRORS[new URLSearchParams(route.split('?')[1] ?? '').get('error') ?? ''] ?? null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    fetch('/v1/auth/config').then((r) => r.json()).then((c: { google?: boolean }) => setGoogle(!!c.google)).catch(() => setGoogle(false));
  }, []);

  async function tenant(e: FormEvent) {
    e.preventDefault(); setBusy(true); setError(null);
    const s: Session = { mode: 'tenant', secret: key.trim(), label: '' };
    try { s.label = (await api<{ tenant: { name: string } }>(s, '/v1/me')).tenant.name; onLogin(s); }
    catch { setError('API key không hợp lệ hoặc đã bị thu hồi. Kiểm tra lại key của tenant.'); }
    finally { setBusy(false); }
  }
  async function adminToken(e: FormEvent) {
    e.preventDefault(); setBusy(true); setError(null);
    const s: Session = { mode: 'admin', secret: token.trim(), label: 'Quản trị (token)', via: 'token' };
    try { await api(s, '/v1/admin/tenants'); onLogin(s); }
    catch { setError('Admin token không đúng.'); }
    finally { setBusy(false); }
  }

  return (
    <main className="login2">
      <div className="login2-card">
        <p className="login2-brand">OIG</p>
        <h1 className="serif">Thông tin thị trường, kèm bằng chứng cho từng dòng.</h1>
        {error && <p className="form-error" role="alert">{error}</p>}

        <form onSubmit={tenant} className="login2-form" aria-labelledby="t-h">
          <h2 id="t-h">Đăng nhập tenant</h2>
          <label className="field">
            <span>API key của tenant</span>
            <input type="password" autoComplete="off" spellCheck={false} required value={key} onChange={(e) => setKey(e.target.value)} placeholder="oig_xxxxxxxx_…" />
          </label>
          <button className="btn btn-primary" disabled={busy || !key.trim()}>{busy ? 'Đang kiểm tra…' : 'Đăng nhập'}</button>
          <p className="muted small">Key chỉ được giữ trong tab này và bị xoá khi bạn đóng tab.</p>
        </form>

        <section className="login2-admin" aria-labelledby="a-h">
          <h2 id="a-h">Quản trị</h2>
          {google ? (
            <a className="btn google-btn" href="/v1/auth/google/start?returnTo=%23%2Fadmin">
              <svg width="18" height="18" viewBox="0 0 48 48" aria-hidden="true"><path fill="#4285F4" d="M45.1 24.5c0-1.6-.1-2.8-.4-4.1H24v7.7h12.1c-.2 2-1.6 5-4.6 7l-.04.27 6.7 5.2.46.04c4.3-3.9 6.5-9.7 6.5-16.1z"/><path fill="#34A853" d="M24 46c6 0 11.1-2 14.8-5.4l-7.1-5.5c-1.9 1.3-4.4 2.2-7.7 2.2-5.9 0-10.9-3.9-12.7-9.3l-.26.02-7 5.4-.09.25C7.6 40.9 15.2 46 24 46z"/><path fill="#FBBC05" d="M11.3 28c-.5-1.4-.7-2.9-.7-4.5s.3-3.1.7-4.5v-.3l-7.1-5.5-.23.11C2.4 16.4 1.6 20 1.6 23.5s.8 7.1 2.4 10.2L11.3 28z"/><path fill="#EB4335" d="M24 9.7c4.2 0 7 1.8 8.6 3.3l6.3-6.1C35.1 3.4 30 1 24 1 15.2 1 7.6 6.1 3.9 13.3l7.3 5.7C13.1 13.6 18.1 9.7 24 9.7z"/></svg>
              Đăng nhập bằng Google
            </a>
          ) : google === false && !privatePath ? (
            <p className="muted small">Đăng nhập quản trị bằng Google chưa được bật trên máy chủ này.</p>
          ) : null}
          {google && <p className="muted small">Chỉ các tài khoản Google trong danh sách quản trị mới vào được.</p>}
          {privatePath && (
            showToken ? (
              <form onSubmit={adminToken} className="login2-form">
                <label className="field"><span>Admin token (đường nội bộ)</span>
                  <input type="password" autoComplete="off" spellCheck={false} required value={token} onChange={(e) => setToken(e.target.value)} /></label>
                <button className="btn" disabled={busy || !token.trim()}>Đăng nhập bằng token</button>
              </form>
            ) : <button className="btn btn-quiet btn-small" onClick={() => setShowToken(true)}>Dùng admin token (qua IAP tunnel)</button>
          )}
        </section>
      </div>
    </main>
  );
}
