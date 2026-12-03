import { useMemo, useState } from 'react';
import { Empty, ErrorBox, Link, StatusBadge, useApi, useEvents, useInterval, useServerNow } from '../lib.tsx';
import type { Role } from '../main.tsx';
import { liveDetail, RecordDialog, STATUS_ORDER, useRecord } from '../progress.tsx';
import type { LiveData } from './Live.tsx';
import { useNames } from './Plan.tsx';
import { TopBar } from './Projects.tsx';
import { floorLabel, seatLabel } from '../../../shared/seats.ts';
import { fmtRange, fmtTime } from '../../../shared/time.ts';
import type { LiveEmployee, LiveSnapshot, PlanItem } from '../../../shared/types.ts';

const RECORDER_KEY = 'seatflow:recorder';
type Filter = 'todo' | 'waiting' | 'all' | 'done';
const FILTERS: [Filter, string][] = [
  ['todo', '지금 할 일'],
  ['waiting', '대기·예정'],
  ['all', '전체'],
  ['done', '완료'],
];
const TODO = new Set(['ready', 'delayed', 'in_progress']);

function floorOf(s: { building: string; floor: string } | null): string {
  return s ? `${s.building} ${floorLabel(s.floor)}` : '';
}

export function StaffPage({ pid, role, onLogout }: { pid: number; role: Role; onLogout: () => void }) {
  const live = useApi<LiveData>(`/api/projects/${pid}/live`);
  const proj = useApi<{ project: { name: string } }>(`/api/projects/${pid}`);
  useEvents(`/api/projects/${pid}/events`, () => live.reload());
  useInterval(() => live.reload(), 30_000);
  const data = live.data;
  const now = useServerNow(data?.snapshot.now);
  const names = useNames(data?.employees, data?.areas);
  const [by, setBy] = useState(() => localStorage.getItem(RECORDER_KEY) ?? '');
  const [q, setQ] = useState('');
  const [filter, setFilter] = useState<Filter>('todo');
  const [floor, setFloor] = useState('');
  const [limit, setLimit] = useState(50);
  const [rec, setRec] = useState<number | null>(null);
  const { busy, record } = useRecord(pid, by.trim() || undefined);
  const items = useMemo(() => new Map((data?.plan?.items ?? []).map((i) => [i.employeeId, i])), [data?.plan]);
  const emps = useMemo(() => new Map((data?.employees ?? []).map((e) => [e.id, e])), [data?.employees]);
  const tz = data?.settings.timezone ?? 'Asia/Seoul';

  const floors = useMemo(() => {
    const s = new Set<string>();
    for (const it of items.values()) {
      if (it.from) s.add(floorOf(it.from));
      if (it.to) s.add(floorOf(it.to));
    }
    return [...s].sort((a, b) => a.localeCompare(b, 'ko', { numeric: true }));
  }, [items]);

  const rows = useMemo(() => {
    if (!data) return [];
    const ql = q.trim().toLowerCase();
    return data.snapshot.employees
      .filter((le) => {
        const it = items.get(le.employeeId);
        if (!it) return false;
        if (filter === 'todo' && !TODO.has(le.status)) return false;
        if (filter === 'waiting' && !['waiting', 'scheduled', 'staged', 'unplanned'].includes(le.status)) return false;
        if (filter === 'done' && le.status !== 'done') return false;
        if (floor && floorOf(it.from) !== floor && floorOf(it.to) !== floor) return false;
        if (!ql) return true;
        const e = emps.get(le.employeeId);
        return [e?.name, e?.empNo, e?.dept, seatLabel(it.from), seatLabel(it.to)].join(' ').toLowerCase().includes(ql);
      })
      .sort(
        (a, b) =>
          STATUS_ORDER.indexOf(a.status) - STATUS_ORDER.indexOf(b.status) ||
          (a.stepStart ?? Infinity) - (b.stepStart ?? Infinity) ||
          (items.get(a.employeeId)?.seq ?? 0) - (items.get(b.employeeId)?.seq ?? 0),
      );
  }, [data, q, filter, floor, items, emps]);

  const onSnapshot = (s: LiveSnapshot | undefined) => s && live.setData((d) => (d ? { ...d, snapshot: s } : d));
  const mark = (le: LiveEmployee, field: 'vacated' | 'movedIn') => record(le.employeeId, field, true).then((r) => onSnapshot(r?.snapshot));
  const c = data?.snapshot.counts;
  const recIt = rec !== null ? items.get(rec) : undefined;

  return (
    <>
      {data?.settings.rehearsal && <div className="banner-rehearsal">리허설 모드 — 가상 시각 {fmtTime(now, tz)}</div>}
      <TopBar role={role} onLogout={onLogout} title={<span className="strong" style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', maxWidth: 200 }}>{proj.data?.project.name ?? ''}</span>}>
        {role === 'admin' && (
          <Link to={`/p/${pid}/live`} className="btn ghost sm">
            운영 화면
          </Link>
        )}
      </TopBar>
      <main className="mobile">
        <ErrorBox error={live.error} />
        {data && !data.plan && <Empty>아직 확정된 이동 계획이 없습니다.</Empty>}
        {data?.plan && c && (
          <>
            <div className="row between" style={{ marginBottom: 10 }}>
              <div className="strong" style={{ fontSize: 20 }}>
                {fmtTime(now, tz)}
              </div>
              <div className="row small">
                <span className="badge done">완료 {c.done}</span>
                <span className="badge ready">가능 {c.ready}</span>
                <span className="badge waiting">대기 {c.waiting}</span>
                <span className="badge delayed">지연 {c.delayed}</span>
              </div>
            </div>
            {data.snapshot.delays.length > 0 && (
              <div className="notice danger" style={{ marginBottom: 10 }}>
                지연 {data.snapshot.delays.length}건:{' '}
                {data.snapshot.delays
                  .slice(0, 3)
                  .map((d) => `${names.emp(d.employeeId)}(${seatLabel(d.causeSeat)}, ${d.affectedIds.length}명 대기)`)
                  .join(', ')}
                {data.snapshot.delays.length > 3 ? ' …' : ''}
              </div>
            )}
            <div className="col" style={{ marginBottom: 12 }}>
              <label className="row small">
                <span className="nowrap">기록자</span>
                <input
                  className="input grow"
                  value={by}
                  placeholder="내 이름 (기록에 함께 남습니다)"
                  onChange={(e) => {
                    setBy(e.target.value);
                    localStorage.setItem(RECORDER_KEY, e.target.value);
                  }}
                  maxLength={40}
                />
              </label>
              <input className="input" style={{ height: 44, fontSize: 16 }} placeholder="이름·사번·좌석 검색" value={q} onChange={(e) => (setQ(e.target.value), setLimit(50))} type="search" />
              <div className="row">
                <div className="chips grow">
                  {FILTERS.map(([k, label]) => (
                    <button key={k} type="button" className={`chip ${filter === k ? 'on' : ''}`} onClick={() => (setFilter(k), setLimit(50))}>
                      {label}
                    </button>
                  ))}
                </div>
                <select className="input sm" value={floor} onChange={(e) => (setFloor(e.target.value), setLimit(50))}>
                  <option value="">모든 층</option>
                  {floors.map((f) => (
                    <option key={f}>{f}</option>
                  ))}
                </select>
              </div>
            </div>
            {rows.length === 0 ? (
              <Empty>{filter === 'todo' ? '지금 할 일이 없습니다.' : '해당하는 직원이 없습니다.'}</Empty>
            ) : (
              <div className="card-list">
                {rows.slice(0, limit).map((le) => (
                  <StaffCard
                    key={le.employeeId}
                    le={le}
                    it={items.get(le.employeeId)!}
                    emp={emps.get(le.employeeId)}
                    names={names}
                    tz={tz}
                    busy={busy}
                    onMark={(f) => mark(le, f)}
                    onEdit={() => setRec(le.employeeId)}
                  />
                ))}
                {rows.length > limit && (
                  <button className="btn block" onClick={() => setLimit(limit + 50)}>
                    더 보기 ({rows.length - limit}명 남음)
                  </button>
                )}
              </div>
            )}
          </>
        )}
      </main>
      {rec !== null && recIt && data && (
        <RecordDialog
          pid={pid}
          tz={tz}
          now={now}
          name={names.emp(rec)}
          item={recIt}
          le={data.snapshot.employees.find((l) => l.employeeId === rec)}
          area={data.areas.find((a) => a.id === recIt.stagingAreaId)}
          by={by.trim() || undefined}
          onClose={() => setRec(null)}
          onDone={live.reload}
        />
      )}
    </>
  );
}

function StaffCard(props: {
  le: LiveEmployee;
  it: PlanItem;
  emp: { name: string; empNo: string; dept: string } | undefined;
  names: ReturnType<typeof useNames>;
  tz: string;
  busy: boolean;
  onMark: (f: 'vacated' | 'movedIn') => void;
  onEdit: () => void;
}) {
  const { le, it, tz, names } = props;
  const canVacate = it.kind !== 'new' && !le.vacatedAt && it.mode !== 'blocked';
  const canMoveIn = it.kind !== 'leave' && !le.movedInAt && it.mode !== 'blocked';
  return (
    <div className="emp-card">
      <div className="row between">
        <div>
          <span className="strong" style={{ fontSize: 16 }}>
            {props.emp?.name}
          </span>{' '}
          <span className="small muted">
            {props.emp?.empNo} {props.emp?.dept}
          </span>
        </div>
        <StatusBadge status={le.status} />
      </div>
      <div className="small" style={{ marginTop: 6 }}>
        <span className="seat strong">{it.from ? seatLabel(it.from) : '신규'}</span>
        <span className="arrow">→</span>
        {it.mode === 'staged' && (
          <>
            <span className="badge purple">{names.area(it.stagingAreaId)}</span>
            <span className="arrow">→</span>
          </>
        )}
        <span className="seat strong">{it.to ? seatLabel(it.to) : '비우기만'}</span>
      </div>
      <div className="small muted" style={{ marginTop: 4 }}>
        {it.mode === 'staged'
          ? `적치 반입 ${fmtRange(it.vacateStart, it.vacateEnd, tz)} · 새 자리 ${fmtRange(it.moveInStart, it.moveInEnd, tz)}`
          : it.mode === 'direct'
            ? `예정 ${fmtRange(it.vacateStart ?? it.moveInStart, it.vacateEnd ?? it.moveInEnd, tz)}`
            : '일정 미정'}
      </div>
      <div className={`small ${le.status === 'delayed' ? 'danger-text' : le.status === 'waiting' ? 'warn-text' : ''}`} style={{ marginTop: 4 }}>
        {liveDetail(le, it, names.emp, tz)}
      </div>
      <div className="actions">
        {it.kind !== 'new' ? (
          <button className={`btn lg ${canVacate && le.status !== 'scheduled' ? 'primary' : ''}`} disabled={props.busy || !canVacate} onClick={() => props.onMark('vacated')}>
            {le.vacatedAt ? `비움 ${fmtTime(le.vacatedAt, tz)}` : '자리 비움 완료'}
          </button>
        ) : (
          <div />
        )}
        {it.kind !== 'leave' ? (
          <button className={`btn lg ${canMoveIn && (le.vacatedAt || (it.kind === 'new' && le.status !== 'scheduled')) ? 'primary' : ''}`} disabled={props.busy || !canMoveIn} onClick={() => props.onMark('movedIn')}>
            {le.movedInAt ? `도착 ${fmtTime(le.movedInAt, tz)}` : '새 자리 도착'}
          </button>
        ) : (
          <div />
        )}
      </div>
      <div className="right" style={{ marginTop: 6 }}>
        <button className="btn ghost sm" onClick={props.onEdit}>
          시각 정정 · 기록 이력
        </button>
      </div>
    </div>
  );
}
