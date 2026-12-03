import { StrictMode, useCallback, useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { get, post } from './api.ts';
import { Link, navigate, ToastProvider, usePath } from './lib.tsx';
import { EmployeeView } from './pages/EmployeeView.tsx';
import { Login } from './pages/Login.tsx';
import { ProjectShell } from './pages/ProjectShell.tsx';
import { Projects } from './pages/Projects.tsx';
import { StaffPage } from './pages/Staff.tsx';
import './styles.css';

export type Role = 'admin' | 'staff';

function App() {
  const path = usePath();
  const [role, setRole] = useState<Role | null | undefined>(undefined);
  const refresh = useCallback(() => {
    get<{ role: Role | null }>('/api/me')
      .then((r) => setRole(r.role))
      .catch(() => setRole(null));
  }, []);
  useEffect(refresh, [refresh]);
  useEffect(() => {
    const on = () => setRole(null);
    window.addEventListener('seatflow:unauthorized', on);
    return () => window.removeEventListener('seatflow:unauthorized', on);
  }, []);

  // 직원 개인 화면은 로그인 없이
  const emp = /^\/e\/([^/]+)$/.exec(path);
  if (emp) return <EmployeeView token={emp[1]} />;

  if (role === undefined) return null;
  if (!role) return <Login onLogin={(r) => setRole(r)} />;

  const logout = async () => {
    await post('/api/logout');
    setRole(null);
    navigate('/');
  };

  const staff = /^\/staff\/(\d+)$/.exec(path);
  if (staff) return <StaffPage pid={Number(staff[1])} role={role} onLogout={logout} />;
  const proj = /^\/p\/(\d+)(?:\/([a-z]+))?(?:\/(\d+))?$/.exec(path);
  if (proj) {
    if (role !== 'admin') {
      navigate(`/staff/${proj[1]}`, true);
      return null;
    }
    return <ProjectShell pid={Number(proj[1])} tab={proj[2] ?? 'roster'} sub={proj[3] ? Number(proj[3]) : null} onLogout={logout} />;
  }
  if (path === '/' || path === '/login') return <Projects role={role} onLogout={logout} />;
  return (
    <div className="center-screen">
      <div className="col" style={{ alignItems: 'center' }}>
        <h1>페이지를 찾을 수 없습니다</h1>
        <Link to="/">처음으로</Link>
      </div>
    </div>
  );
}

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <ToastProvider>
      <App />
    </ToastProvider>
  </StrictMode>,
);
