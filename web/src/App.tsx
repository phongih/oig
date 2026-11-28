import { useState } from 'react';
import { loadSession, saveSession, type Session } from './api';
import { AdminAudit, AdminSources, AdminTenants } from './pages/Admin';
import { EvalItem, EvalSet, EvalSets } from './pages/Eval';
import { SourceDetail } from './pages/SourceDetail';
import { SourceNew } from './pages/SourceNew';
import { SourceImport } from './pages/SourceImport';
import { TenantDetail } from './pages/TenantDetail';
import { Login } from './pages/Login';
import { Overview } from './pages/Overview';
import { Market } from './pages/Market';
import { SignalDetail } from './pages/SignalDetail';
import { Signals } from './pages/Signals';
import { Sources } from './pages/Sources';
import { Usage } from './pages/Usage';
import { go, match, useRoute } from './router';

const TENANT_NAV = [
  { href: '/', label: 'Tổng quan' },
  { href: '/signals', label: 'Signal' },
  { href: '/market', label: 'Thị trường' },
  { href: '/sources', label: 'Nguồn' },
  { href: '/usage', label: 'Sử dụng AI' },
];
const ADMIN_NAV = [
  { href: '/admin/sources', label: 'Nguồn' },
  { href: '/admin/tenants', label: 'Tenant' },
  { href: '/admin/eval', label: 'Đánh giá' },
  { href: '/admin/audit', label: 'Audit' },
];

export function App() {
  const [session, setSession] = useState<Session | null>(loadSession);
  const route = useRoute();

  if (!session) {
    return <Login onLogin={(s) => { saveSession(s); setSession(s); go(s.mode === 'admin' ? '/admin/sources' : '/'); }} />;
  }
  const nav = session.mode === 'admin' ? ADMIN_NAV : TENANT_NAV;
  const path = route.split('?')[0] ?? '/';
  const active = (href: string) => (href === '/' ? path === '/' : path === href || path.startsWith(`${href}/`));

  let page: React.ReactNode;
  if (session.mode === 'admin') {
    const src = match('/admin/sources/:id', route);
    if (path === '/admin/sources/new') page = <SourceNew session={session} />;
    else if (path === '/admin/sources/import') page = <SourceImport session={session} />;
    else if (src) page = <SourceDetail key={src.id} session={session} id={src.id!} created={route.includes('created=1')} />;
    else if (match('/admin/tenants/:id', route)) { const t = match('/admin/tenants/:id', route)!; page = <TenantDetail key={t.id} session={session} id={t.id!} />; }
    else if (match('/admin/eval/items/:id', route)) { const e = match('/admin/eval/items/:id', route)!; page = <EvalItem key={e.id} session={session} id={e.id!} />; }
    else if (match('/admin/eval/:id', route)) { const e = match('/admin/eval/:id', route)!; page = <EvalSet key={e.id} session={session} id={e.id!} />; }
    else if (path === '/admin/eval') page = <EvalSets session={session} />;
    else if (path === '/admin/tenants') page = <AdminTenants session={session} />;
    else if (path === '/admin/audit') page = <AdminAudit session={session} />;
    else page = <AdminSources session={session} />;
  } else {
    const detail = match('/signals/:id', route);
    if (detail) page = <SignalDetail key={detail.id} session={session} id={detail.id!} />;
    else if (path === '/signals') page = <Signals session={session} route={route} />;
    else if (path === '/market') page = <Market session={session} />;
    else if (path === '/sources') page = <Sources session={session} />;
    else if (path === '/usage') page = <Usage session={session} />;
    else page = <Overview session={session} />;
  }

  return (
    <div className="shell">
      <a href="#main" className="skip">Bỏ qua điều hướng</a>
      <nav className="side" aria-label="Điều hướng chính">
        <div className="brand"><div className="login-mark small" aria-hidden="true"><span /><span /><span /></div>OIG</div>
        <p className="who">{session.label}</p>
        <ul>
          {nav.map((n) => <li key={n.href}><a href={`#${n.href}`} aria-current={active(n.href) ? 'page' : undefined}>{n.label}</a></li>)}
        </ul>
        <button className="btn btn-quiet signout" onClick={() => { saveSession(null); setSession(null); go('/'); }}>Đăng xuất</button>
      </nav>
      <main id="main" className="content">{page}</main>
    </div>
  );
}
