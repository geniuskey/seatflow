import { createContext, useContext, useEffect, useRef } from 'react';
import { Link, useApi, useEvents } from '../lib.tsx';
import { Conditions } from './Conditions.tsx';
import { LayoutPage } from './Layout.tsx';
import { LivePage } from './Live.tsx';
import { PlanPage } from './Plan.tsx';
import { TopBar } from './Projects.tsx';
import { Roster } from './Roster.tsx';
import { Seats } from './Seats.tsx';
import type { Project } from '../../../shared/types.ts';

export interface ProjectCtx {
  project: Project;
  now: number;
  reloadProject: () => void;
}

const Ctx = createContext<ProjectCtx | null>(null);
export const useProject = () => useContext(Ctx)!;

const TABS: [string, string][] = [
  ['layout', '배치도'],
  ['roster', '배치표'],
  ['seats', '좌석'],
  ['conditions', '조건'],
  ['plan', '이동 계획'],
  ['live', '당일 현황'],
];

const listeners = new Set<(type: string) => void>();

/** 프로젝트 서버 이벤트(data, plan, progress, clock) 구독 */
export function useProjectEvents(fn: (type: string) => void): void {
  const ref = useRef(fn);
  ref.current = fn;
  useEffect(() => {
    const h = (t: string) => ref.current(t);
    listeners.add(h);
    return () => {
      listeners.delete(h);
    };
  }, []);
}

export function ProjectShell({ pid, tab, sub, onLogout }: { pid: number; tab: string; sub: number | null; onLogout: () => void }) {
  const { data, error, reload } = useApi<{ project: Project; now: number }>(`/api/projects/${pid}`);
  useEvents(`/api/projects/${pid}/events`, (type) => {
    if (type === 'data' || type === 'clock') reload();
    for (const fn of listeners) fn(type);
  });
  if (error) return <div className="page notice danger">{error.message}</div>;
  if (!data) return null;
  const p = data.project;
  return (
    <Ctx.Provider value={{ project: p, now: data.now, reloadProject: reload }}>
      {p.settings.rehearsal && <div className="banner-rehearsal">리허설 모드 — 가상 시각으로 진행을 연습 중입니다</div>}
      <TopBar
        role="admin"
        onLogout={onLogout}
        title={
          <span className="strong hide-sm" style={{ maxWidth: 260, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
            {p.name}
          </span>
        }
      >
        <nav className="tabs">
          {TABS.map(([k, label]) => (
            <Link key={k} to={`/p/${pid}/${k}`} className={tab === k ? 'on' : ''}>
              {label}
            </Link>
          ))}
        </nav>
      </TopBar>
      {tab === 'layout' && <LayoutPage />}
      {tab === 'roster' && <Roster />}
      {tab === 'seats' && <Seats />}
      {tab === 'conditions' && <Conditions />}
      {tab === 'plan' && <PlanPage planId={sub} />}
      {tab === 'live' && <LivePage />}
    </Ctx.Provider>
  );
}
