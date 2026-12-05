import { useEffect, useState } from 'react';
import { api } from './api';
import { rememberPackNames } from './format';
import { loadSession, saveSession, type Session } from './api';
import { AdminAudit, AdminSources, AdminTenants } from './pages/Admin';
import { Suggestions } from './pages/Suggestions';
import { AdminHome } from './pages/AdminHome';
import { DialogHost } from './dialog';
import { EvalItem, EvalSet, EvalSets } from './pages/Eval';
import { PackDetail, PackImport, PackList } from './pages/Packs';
import { SourceDetail } from './pages/SourceDetail';
import { SourceNew } from './pages/SourceNew';
import { SourceImport } from './pages/SourceImport';
import { TenantDetail } from './pages/TenantDetail';
import { TenantWizard } from './pages/TenantWizard';
import { Login } from './pages/Login';
import { Overview } from './pages/Overview';
import { Market } from './pages/Market';
import { Organizations } from './pages/Organizations';
import { SignalDetail } from './pages/SignalDetail';
import { Signals } from './pages/Signals';
import { Sources } from './pages/Sources';
import { Usage } from './pages/Usage';
import { go, match, useRoute } from './router';

const TENANT_NAV = [
  { href: '/', label: 'Bản tin' },
  { href: '/signals', label: 'Signal' },
  { href: '/market', label: 'Thị trường' },
  { href: '/organizations', label: 'Tổ chức' },
  { href: '/sources', label: 'Nguồn' },
  { href: '/usage', label: 'Sử dụng AI' },
];
const ADMIN_NAV = [
  { href: '/admin', label: 'Tổng quan' },
  { href: '/admin/sources', label: 'Nguồn' },
  { href: '/admin/suggestions', label: 'Gợi ý' },
  { href: '/admin/tenants', label: 'Tenant' },
  { href: '/admin/organizations', label: 'Tổ chức' },
  { href: '/admin/packs', label: 'Pack' },
  { href: '/admin/eval', label: 'Đánh giá' },
  { href: '/admin/audit', label: 'Audit' },
];

export function App() {
  const [session, setSession] = useState<Session | null>(loadSession);
  const route = useRoute();
  const [, setNamesLoaded] = useState(0);
  // After Google sign-in the browser holds a session cookie: pick it up without asking again.
  const [checking, setChecking] = useState(() => !loadSession());
  useEffect(() => {
    if (session) { setChecking(false); return; }
    fetch('/v1/auth/me', { headers: { 'x-oig-admin': '1' } })
      .then((r) => (r.ok ? r.json() : null))
      .then((me: { email: string } | null) => {
        if (me) { const s: Session = { mode: 'admin', secret: '', label: me.email, via: 'google' }; saveSession(s); setSession(s); if (!route.startsWith('/admin')) go('/admin'); }
      })
      .catch(() => undefined)
      .finally(() => setChecking(false));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [session]);
  useEffect(() => {
    const out = () => { saveSession(null); setSession(null); go('/login?error=expired'); };
    window.addEventListener('oig:signed-out', out);
    return () => window.removeEventListener('oig:signed-out', out);
  }, []);
  const [pending, setPending] = useState(0);
  // Unverified count for the tenant menu; refreshed on navigation and whenever a page reports a change.
  useEffect(() => {
    if (session?.mode !== 'tenant') return;
    const load = () => api<{ byStatus: Record<string, number> }>(session, '/v1/stats').then((s) => setPending(s.byStatus.unverified ?? 0)).catch(() => undefined);
    load();
    window.addEventListener('oig:signals-changed', load);
    return () => window.removeEventListener('oig:signals-changed', load);
  }, [session, route.split('?')[0]]);
  // Imported packs have names the console cannot know in advance.
  useEffect(() => {
    if (!session) return;
    const path = session.mode === 'admin' ? '/v1/admin/packs' : '/v1/packs';
    api<{ data: { id: string; name?: string }[] }>(session, path)
      .then((r) => { rememberPackNames(r.data); setNamesLoaded((n) => n + 1); })
      .catch(() => undefined);
  }, [session]);

  if (checking) return null;
  if (!session) {
    return <Login route={route} onLogin={(s) => { saveSession(s); setSession(s); go(s.mode === 'admin' ? '/admin' : '/'); }} />;
  }
  const nav = session.mode === 'admin' ? ADMIN_NAV : TENANT_NAV;
  const path = route.split('?')[0] ?? '/';
  const active = (href: string) => (href === '/' || href === '/admin' ? path === href : path === href || path.startsWith(`${href}/`));

  let page: React.ReactNode;
  if (session.mode === 'admin') {
    const src = match('/admin/sources/:id', route);
    if (path === '/admin/organizations') page = <Organizations session={session} route={route} />;
    else if (path === '/admin/suggestions') page = <Suggestions session={session} />;
    else if (path === '/admin/sources/new') page = <SourceNew session={session} />;
    else if (path === '/admin/sources/import') page = <SourceImport session={session} />;
    else if (src) page = <SourceDetail key={src.id} session={session} id={src.id!} created={route.includes('created=1')} />;
    else if (path === '/admin/tenants/new') page = <TenantWizard session={session} />;
    else if (match('/admin/tenants/:id', route)) { const t = match('/admin/tenants/:id', route)!; page = <TenantDetail key={t.id} session={session} id={t.id!} />; }
    else if (path === '/admin/packs/import') page = <PackImport session={session} />;
    else if (match('/admin/packs/:id', route)) { const pk = match('/admin/packs/:id', route)!; page = <PackDetail key={pk.id} session={session} id={pk.id!} route={route} />; }
    else if (path === '/admin/packs') page = <PackList session={session} />;
    else if (match('/admin/eval/items/:id', route)) { const e = match('/admin/eval/items/:id', route)!; page = <EvalItem key={e.id} session={session} id={e.id!} />; }
    else if (match('/admin/eval/:id', route)) { const e = match('/admin/eval/:id', route)!; page = <EvalSet key={e.id} session={session} id={e.id!} />; }
    else if (path === '/admin/eval') page = <EvalSets session={session} />;
    else if (path === '/admin/tenants') page = <AdminTenants session={session} />;
    else if (path === '/admin/audit') page = <AdminAudit session={session} />;
    else if (path === '/admin/sources') page = <AdminSources session={session} />;
    else page = <AdminHome session={session} />;
  } else {
    const detail = match('/signals/:id', route);
    if (detail) page = <SignalDetail key={detail.id} session={session} id={detail.id!} />;
    else if (path === '/signals') page = <Signals session={session} route={route} />;
    else if (path === '/organizations') page = <Organizations session={session} route={route} />;
    else if (path === '/market') page = <Market session={session} />;
    else if (path === '/sources') page = <Sources session={session} />;
    else if (path === '/usage') page = <Usage session={session} />;
    else page = <Overview session={session} />;
  }

  const signOut = () => {
    if (session.via === 'google') void fetch('/v1/auth/logout', { method: 'POST', headers: { 'x-oig-admin': '1' } }).catch(() => undefined);
    saveSession(null); setSession(null); go('/');
  };
  const isAdmin = session.mode === 'admin';
  {
    return (
      <div className={`t-shell${isAdmin ? ' is-admin' : ''}`}>
        <a href="#main" className="skip">Bỏ qua điều hướng</a>
        <header className="t-bar">
          <div className="t-bar-inner">
            <a className="t-brand" href={isAdmin ? '#/admin' : '#/'} aria-label={isAdmin ? 'OIG, về Tổng quan quản trị' : 'OIG, về Bản tin'}>OIG</a>
            {isAdmin ? <span className="t-role">Quản trị</span> : <span className="t-tenant">{session.label}</span>}
            <nav aria-label="Điều hướng chính" className="t-nav">
              {nav.map((n) => (
                <a key={n.href} href={`#${n.href}`} aria-current={active(n.href) ? 'page' : undefined}>
                  {n.label}{n.href === '/signals' && pending > 0 && <span className="t-count" aria-label={`${pending} chưa xác minh`}>{pending}</span>}
                </a>
              ))}
            </nav>
            {isAdmin && <span className="t-tenant t-user" title={session.via === 'google' ? 'Đăng nhập bằng Google' : 'Đăng nhập bằng admin token'}>{session.label}</span>}
            <button className="t-signout" onClick={signOut}>Đăng xuất</button>
          </div>
        </header>
        <main id="main" className="t-main">{page}</main>
        <DialogHost />
      </div>
    );
  }

}
