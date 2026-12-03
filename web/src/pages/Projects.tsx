import { useState } from 'react';
import { post } from '../api.ts';
import { Empty, Link, Modal, navigate, useAction, useApi } from '../lib.tsx';
import type { Role } from '../main.tsx';
import { fmtDateTime } from '../../../shared/time.ts';
import type { PlanMetrics, Project } from '../../../shared/types.ts';

type Row = Project & { employeeCount: number; activePlan: { id: number; version: number; metrics: PlanMetrics } | null };

export function TopBar(props: { role: Role; onLogout: () => void; children?: React.ReactNode; title?: React.ReactNode }) {
  return (
    <header className="topbar">
      <Link to="/" className="brand">
        <span className="brand-mark">S</span>
        <span className="hide-sm">SeatFlow</span>
      </Link>
      {props.title}
      {props.children}
      <div className="spacer" />
      <span className="badge">{props.role === 'admin' ? '운영자' : '현장 담당자'}</span>
      <button className="btn ghost sm" onClick={props.onLogout}>
        로그아웃
      </button>
    </header>
  );
}

export function Projects({ role, onLogout }: { role: Role; onLogout: () => void }) {
  const { data, error } = useApi<{ projects: Row[] }>('/api/projects');
  const [creating, setCreating] = useState(false);
  const [pwOpen, setPwOpen] = useState(false);
  return (
    <>
      <TopBar role={role} onLogout={onLogout} />
      <main className="page narrow">
        <div className="page-head">
          <div className="grow">
            <h1>이사 프로젝트</h1>
            <div className="sub">한 번의 자리 이동(이사일 묶음)마다 프로젝트를 하나 만듭니다.</div>
          </div>
          {role === 'admin' && (
            <>
              <button className="btn" onClick={() => setPwOpen(true)}>
                비밀번호 변경
              </button>
              <button className="btn primary" onClick={() => setCreating(true)}>
                새 프로젝트
              </button>
            </>
          )}
        </div>
        {error && <div className="notice danger">{error.message}</div>}
        <div className="panel">
          {data && data.projects.length === 0 && <Empty>아직 프로젝트가 없습니다.</Empty>}
          {data?.projects.map((p) => (
            <div key={p.id} className="panel-body row between" style={{ borderBottom: '1px solid var(--line)' }}>
              <div>
                <Link to={role === 'admin' ? `/p/${p.id}/roster` : `/staff/${p.id}`} className="strong">
                  {p.name}
                </Link>
                <div className="small muted">
                  직원 {p.employeeCount}명 · 이사 가능 시간 {p.settings.windows.length ? p.settings.windows.map((w) => `${w.start.replace('T', ' ')}~${w.end.slice(11)}`).join(', ') : '미정'}
                </div>
              </div>
              <div className="row">
                {p.activePlan ? (
                  <span className="badge ok">
                    확정 v{p.activePlan.version} · 종료 {p.activePlan.metrics.endAt ? fmtDateTime(p.activePlan.metrics.endAt, p.settings.timezone) : '-'}
                  </span>
                ) : (
                  <span className="badge">확정 계획 없음</span>
                )}
                {role === 'admin' && (
                  <Link to={`/p/${p.id}/live`} className="btn sm">
                    당일 현황
                  </Link>
                )}
                <Link to={`/staff/${p.id}`} className="btn sm">
                  현장 화면
                </Link>
              </div>
            </div>
          ))}
        </div>
      </main>
      {creating && <CreateProject onClose={() => setCreating(false)} />}
      {pwOpen && <PasswordDialog onClose={() => setPwOpen(false)} />}
    </>
  );
}

function CreateProject({ onClose }: { onClose: () => void }) {
  const [name, setName] = useState('');
  const [date, setDate] = useState('');
  const [start, setStart] = useState('09:00');
  const [end, setEnd] = useState('18:00');
  const [slot, setSlot] = useState(15);
  const { busy, run } = useAction();
  const submit = () =>
    run(async () => {
      const r = await post<{ project: Project }>('/api/projects', {
        name,
        settings: { slotMinutes: slot, windows: date ? [{ start: `${date}T${start}`, end: `${date}T${end}` }] : [] },
      });
      navigate(`/p/${r.project.id}/roster`);
    });
  return (
    <Modal
      title="새 이사 프로젝트"
      onClose={onClose}
      foot={
        <>
          <button className="btn" onClick={onClose}>
            취소
          </button>
          <button className="btn primary" disabled={!name.trim() || busy} onClick={submit}>
            만들기
          </button>
        </>
      }
    >
      <div className="col">
        <label className="field">
          <span>이름</span>
          <input className="input" value={name} onChange={(e) => setName(e.target.value)} placeholder="예: 2026년 12월 본관 재배치" autoFocus />
        </label>
        <div className="row">
          <label className="field grow">
            <span>이사일</span>
            <input className="input" type="date" value={date} onChange={(e) => setDate(e.target.value)} />
          </label>
          <label className="field">
            <span>시작</span>
            <input className="input" type="time" value={start} onChange={(e) => setStart(e.target.value)} />
          </label>
          <label className="field">
            <span>끝</span>
            <input className="input" type="time" value={end} onChange={(e) => setEnd(e.target.value)} />
          </label>
        </div>
        <label className="field">
          <span>시간대 단위(분) — 짐 한 번 옮기는 데 잡는 시간</span>
          <select className="input" value={slot} onChange={(e) => setSlot(Number(e.target.value))}>
            {[10, 15, 20, 30, 60].map((m) => (
              <option key={m} value={m}>
                {m}분
              </option>
            ))}
          </select>
        </label>
        <div className="small muted">점심시간·여러 날짜 등 이사 가능 시간은 만든 뒤 ‘조건’에서 더 정할 수 있습니다.</div>
      </div>
    </Modal>
  );
}

function PasswordDialog({ onClose }: { onClose: () => void }) {
  const [role, setRole] = useState<Role>('staff');
  const [pw, setPw] = useState('');
  const { busy, run } = useAction();
  return (
    <Modal
      title="비밀번호 변경"
      onClose={onClose}
      foot={
        <>
          <button className="btn" onClick={onClose}>
            닫기
          </button>
          <button className="btn primary" disabled={pw.length < 8 || busy} onClick={() => run(() => post('/api/password', { role, password: pw }), '변경했습니다.').then((r) => r && onClose())}>
            변경
          </button>
        </>
      }
    >
      <div className="col">
        <div className="row">
          <button className={`btn grow ${role === 'admin' ? 'on' : ''}`} onClick={() => setRole('admin')}>
            운영자
          </button>
          <button className={`btn grow ${role === 'staff' ? 'on' : ''}`} onClick={() => setRole('staff')}>
            현장 담당자
          </button>
        </div>
        <label className="field">
          <span>새 비밀번호 (8자 이상)</span>
          <input className="input" type="password" value={pw} onChange={(e) => setPw(e.target.value)} autoComplete="new-password" />
        </label>
      </div>
    </Modal>
  );
}
