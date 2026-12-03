import { useState } from 'react';
import { post } from '../api.ts';
import type { Role } from '../main.tsx';

export function Login({ onLogin }: { onLogin: (r: Role) => void }) {
  const [role, setRole] = useState<Role>('admin');
  const [pw, setPw] = useState('');
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);
  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setErr('');
    try {
      const r = await post<{ role: Role }>('/api/login', { role, password: pw });
      onLogin(r.role);
    } catch (x) {
      setErr((x as Error).message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="center-screen">
      <form className="panel login" onSubmit={submit}>
        <div className="panel-body col">
          <div className="brand">
            <span className="brand-mark">S</span> SeatFlow
          </div>
          <div className="muted">사내 자리 이동 계획·진행 관리</div>
          <div className="row">
            <button type="button" className={`btn grow ${role === 'admin' ? 'on' : ''}`} onClick={() => setRole('admin')}>
              운영자
            </button>
            <button type="button" className={`btn grow ${role === 'staff' ? 'on' : ''}`} onClick={() => setRole('staff')}>
              현장 담당자
            </button>
          </div>
          <label className="field">
            <span>비밀번호</span>
            <input className="input" type="password" value={pw} onChange={(e) => setPw(e.target.value)} autoFocus autoComplete="current-password" />
          </label>
          {err && <div className="notice danger">{err}</div>}
          <button className="btn primary" disabled={busy || !pw}>
            로그인
          </button>
          <div className="small faint">직원은 운영자가 보낸 개인 안내 링크로 들어옵니다.</div>
        </div>
      </form>
    </div>
  );
}
