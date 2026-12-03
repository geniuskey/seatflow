/**
 * 배치도: 층별 도면 설계 + 도면 위에서 AS-IS / TO-BE 자리 지정 + 이동 보기 + 당일 현황
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { api, post } from '../api.ts';
import { Board, type BoardMode, type Patch } from '../floor/Board.tsx';
import { Designer, type SeatUse } from '../floor/Designer.tsx';
import { DragGhost } from '../floor/drag.tsx';
import { confirmDialog, Empty, Link, Modal, useAction, useApi, useInterval, useQueryParam, useToast } from '../lib.tsx';
import type { LiveData } from './Live.tsx';
import type { PlanDetail } from './Plan.tsx';
import { useProject, useProjectEvents } from './ProjectShell.tsx';
import type { RosterData } from './Roster.tsx';
import { compareFloors, effectiveSeat, floorId, generateDoc, type FloorPlan } from '../../../shared/floorplan.ts';
import { curSeatRaw, floorLabel, newSeatRaw, normKey, seatComplete, seatKey } from '../../../shared/seats.ts';
import type { PlanSummary, Project, Seat, StagingArea } from '../../../shared/types.ts';
import { validateEmployees } from '../../../shared/validate.ts';

type Mode = 'design' | BoardMode;
const MODES: [Mode, string, string][] = [
  ['design', '도면 설계', '층·구역·좌석을 그립니다'],
  ['asis', 'AS-IS 배치', '지금 앉은 자리'],
  ['tobe', 'TO-BE 배치', '이사 후 자리'],
  ['moves', '이동 보기', '누가 어디로, 언제'],
  ['live', '당일 현황', '확정 계획의 실제 진행 상황'],
];

export function LayoutPage() {
  const { project } = useProject();
  const pid = project.id;
  const toast = useToast();
  const { busy, run } = useAction();
  const fps = useApi<{ floorplans: FloorPlan[] }>(`/api/projects/${pid}/floorplans`);
  const roster = useApi<RosterData>(`/api/projects/${pid}/employees`);
  const cond = useApi<{ areas: StagingArea[] }>(`/api/projects/${pid}/conditions`);
  const [modeQ, setModeQ] = useQueryParam('mode');
  const [floorsQ, setFloorsQ] = useQueryParam('floors');
  const [zonesQ, setZonesQ] = useQueryParam('zones');
  const [dialog, setDialog] = useState<'add' | 'import' | null>(null);
  const dirty = useRef(false);

  const mode: Mode = (MODES.some(([m]) => m === modeQ) ? modeQ : 'tobe') as Mode;
  const plansList = useApi<{ plans: PlanSummary[] }>(mode === 'moves' ? `/api/projects/${pid}/plans` : null);
  const planId = useMemo(() => {
    const list = plansList.data?.plans ?? [];
    return (list.find((p) => p.status === 'active') ?? list.find((p) => p.status === 'draft'))?.id ?? null;
  }, [plansList.data]);
  const planDetail = useApi<PlanDetail>(mode === 'moves' && planId ? `/api/plans/${planId}` : null);
  const live = useApi<LiveData>(mode === 'live' ? `/api/projects/${pid}/live` : null);
  useInterval(() => mode === 'live' && live.reload(), 30_000);

  useProjectEvents((t) => {
    if (mode === 'live' && (t === 'progress' || t === 'plan' || t === 'clock' || t === 'data')) live.reload();
    if (t === 'layout') fps.reload();
    if (t === 'data') {
      roster.reload();
      cond.reload();
    }
    if (t === 'plan' || t === 'data') plansList.reload();
  });

  const floors = useMemo(() => [...(fps.data?.floorplans ?? [])].sort(compareFloors), [fps.data]);
  const selIds = useMemo(() => {
    const want = floorsQ
      .split(',')
      .map(Number)
      .filter((id) => floors.some((f) => f.id === id));
    if (want.length) return want;
    return floors.length <= 3 ? floors.map((f) => f.id) : floors.slice(0, 1).map((f) => f.id);
  }, [floorsQ, floors]);
  const designId = selIds[0] ?? null;
  const shown = useMemo(() => floors.filter((f) => (mode === 'design' ? f.id === designId : selIds.includes(f.id))), [floors, selIds, designId, mode]);
  const zoneNames = useMemo(() => {
    const m = new Map<string, string>();
    for (const f of shown) for (const z of f.doc.zones) if (z.name.trim()) m.set(normKey(z.name), z.name);
    return [...m].sort((a, b) => a[1].localeCompare(b[1], 'ko', { numeric: true }));
  }, [shown]);
  const zoneFilter = useMemo(() => {
    const set = new Set(zonesQ.split(',').filter((z) => zoneNames.some(([k]) => k === z)));
    return set.size ? set : null;
  }, [zonesQ, zoneNames]);

  const guard = () => !dirty.current || confirmDialog('도면에 저장하지 않은 변경이 있습니다. 버리고 넘어갈까요?');
  const setMode = (m: Mode) => {
    if (m === mode || !guard()) return;
    dirty.current = false;
    setModeQ(m === 'tobe' ? '' : m);
  };
  const toggleFloor = (id: number, only: boolean) => {
    if (!guard()) return;
    dirty.current = false;
    if (mode === 'design' || only) return setFloorsQ(String(id));
    const next = selIds.includes(id) ? selIds.filter((x) => x !== id) : [...selIds, id];
    setFloorsQ((next.length ? next : [id]).join(','));
  };
  const toggleZone = (k: string) => {
    const cur = new Set(zoneFilter ?? []);
    if (cur.has(k)) cur.delete(k);
    else cur.add(k);
    setZonesQ([...cur].join(','));
  };

  // 배치표 좌석 사용 현황 (설계 화면에서 지울 때 경고)
  const usage = useMemo(() => {
    const m = new Map<string, SeatUse>();
    const get = (k: string) => {
      let u = m.get(k);
      if (!u) m.set(k, (u = { cur: [], next: [] }));
      return u;
    };
    for (const e of roster.data?.employees ?? []) {
      const kind = roster.data!.kinds[e.id];
      const c = effectiveSeat(e, kind, 'cur');
      const n = effectiveSeat(e, kind, 'new');
      if (c) get(seatKey(c)).cur.push(e.name);
      if (n) get(seatKey(n)).next.push(e.name);
    }
    return m;
  }, [roster.data]);

  /** 끌어 놓기 결과를 바로 화면에 반영하고 서버에 저장. 실패하면 되돌린다 */
  const apply = useCallback(
    async (patches: Patch[]): Promise<boolean> => {
      const prev = roster.data;
      if (!prev) return false;
      const byId = new Map(patches.map((p) => [p.id, p.patch]));
      const employees = prev.employees.map((e) => (byId.has(e.id) ? { ...e, ...byId.get(e.id) } : e));
      const v = validateEmployees(employees, { timezone: project.settings.timezone, windows: project.settings.windows, emptySeats: prev.emptySeats });
      roster.setData({ ...prev, employees, kinds: Object.fromEntries(v.prepared.map((x) => [x.emp.id, x.kind])) });
      try {
        await api('POST', `/api/projects/${pid}/employees/batch`, { patches });
        return true;
      } catch (e) {
        roster.setData(prev);
        toast((e as Error).message, 'error');
        return false;
      }
    },
    [roster, pid, project.settings, toast],
  );

  const addEmployee = async (x: { name: string; empNo: string; dept: string }) => {
    const r = await run(() => post(`/api/projects/${pid}/employees`, x), `${x.name}을(를) 추가했습니다. 좌석에 끌어 놓으세요.`);
    if (r) roster.reload();
    return !!r;
  };

  const rosterFloors = useMemo(() => seatsByFloor(roster.data), [roster.data]);
  const missingFloors = useMemo(() => {
    const have = new Set(floors.map((f) => floorId(f.building, f.floor)));
    return [...rosterFloors.entries()].filter(([k]) => !have.has(k));
  }, [rosterFloors, floors]);

  const generate = async () => {
    const r = await run(() => post<{ created: number; floorplans: FloorPlan[] }>(`/api/projects/${pid}/floorplans/generate`));
    if (!r) return;
    toast(`배치표 좌석으로 ${r.created}개 층 도면 초안을 만들었습니다. 도면 설계에서 실제 배치에 맞게 옮기세요.`);
    fps.setData({ floorplans: r.floorplans });
    roster.reload();
  };

  const onSaved = useCallback(
    (fp: FloorPlan) => {
      fps.setData((d) => (d ? { floorplans: d.floorplans.map((f) => (f.id === fp.id ? fp : f)) } : d));
      dirty.current = false;
    },
    [fps],
  );

  if (fps.error) return <main className="page notice danger">{fps.error.message}</main>;
  if (!fps.data || !roster.data) return <main className="page" />;

  if (!floors.length)
    return (
      <main className="page narrow">
        <div className="page-head">
          <div className="grow">
            <h1>배치도</h1>
            <div className="sub">층마다 도면을 그리고, 도면 위에서 직원을 끌어 AS-IS·TO-BE 자리를 정합니다. 누가 어디로 움직이는지 화살표로 보입니다.</div>
          </div>
        </div>
        <div className="grid two">
          <div className="panel">
            <div className="panel-body col">
              <h2>배치표 좌석으로 초안 만들기</h2>
              <div className="muted">
                배치표에 적힌 좌석을 층·구역별로 모아 마주 보는 책상 묶음으로 놓습니다. 그다음 실제 배치에 맞게 구역과 좌석을 옮기면 됩니다.
              </div>
              {rosterFloors.size ? (
                <div className="small">
                  {[...rosterFloors.values()].map((f) => `${f.building} ${floorLabel(f.floor)} (${f.zones.size}개 구역, ${f.count}석)`).join(' · ')}
                </div>
              ) : (
                <div className="small faint">배치표에 좌석이 아직 없습니다.</div>
              )}
              <div>
                <button className="btn primary" disabled={busy || !rosterFloors.size} onClick={() => void generate()}>
                  {rosterFloors.size}개 층 초안 만들기
                </button>
              </div>
            </div>
          </div>
          <div className="panel">
            <div className="panel-body col">
              <h2>빈 도면에서 시작</h2>
              <div className="muted">층을 만들고 구역(A·B·C·D…)과 좌석 묶음을 끌어다 놓습니다. 건물 도면 이미지를 배경으로 깔 수 있습니다. 쓰는 구역만(예: C·D 구역) 그려도 됩니다.</div>
              <div className="row">
                <button className="btn" onClick={() => setDialog('add')}>
                  층 추가
                </button>
                <button className="btn" onClick={() => setDialog('import')}>
                  다른 프로젝트 도면 가져오기
                </button>
              </div>
            </div>
          </div>
        </div>
        {dialog === 'add' && <AddFloorDialog pid={pid} floors={floors} rosterFloors={rosterFloors} onClose={() => setDialog(null)} onDone={(fp) => (fps.reload(), setFloorsQ(String(fp.id)), setModeQ('design'))} />}
        {dialog === 'import' && <ImportDialog pid={pid} onClose={() => setDialog(null)} onDone={() => fps.reload()} />}
      </main>
    );

  const designFp = mode === 'design' ? (floors.find((f) => f.id === designId) ?? null) : null;

  return (
    <main className="fp-page">
      <div className="fp-head">
        <div className="seg modes">
          {MODES.map(([m, label, hint]) => (
            <button key={m} type="button" className={`btn ${mode === m ? 'on' : ''}`} onClick={() => setMode(m)} title={hint}>
              {label}
            </button>
          ))}
        </div>
        <div className="floor-chips">
          {floors.map((f) => {
            const on = mode === 'design' ? f.id === designId : selIds.includes(f.id);
            return (
              <button
                key={f.id}
                type="button"
                className={`chip ${on ? 'on' : ''}`}
                onClick={(e) => toggleFloor(f.id, e.altKey)}
                title={mode === 'design' ? '이 층 도면 고치기' : '눌러서 함께 볼 층을 켜고 끕니다 (Alt+클릭: 이 층만)'}
              >
                {f.building} {floorLabel(f.floor)}
                <span className="faint num"> {f.doc.seats.length}</span>
              </button>
            );
          })}
          <button type="button" className="chip add" onClick={() => setDialog('add')}>
            + 층
          </button>
        </div>
        {mode !== 'design' && zoneNames.length > 1 && (
          <div className="floor-chips">
            <span className="small muted">구역</span>
            {zoneNames.map(([k, name]) => (
              <button key={k} type="button" className={`chip sm ${zoneFilter?.has(k) ? 'on' : ''}`} onClick={() => toggleZone(k)}>
                {name}
              </button>
            ))}
            {zoneFilter && (
              <button type="button" className="chip sm ghost" onClick={() => setZonesQ('')}>
                모두
              </button>
            )}
          </div>
        )}
        <div className="grow" />
        {missingFloors.length > 0 && (
          <button type="button" className="btn sm" disabled={busy} onClick={() => void generate()} title={missingFloors.map(([, f]) => `${f.building} ${floorLabel(f.floor)}`).join(', ')}>
            도면 없는 층 {missingFloors.length}개 초안
          </button>
        )}
        <div className="menu-row">
          <button type="button" className="btn sm ghost" onClick={() => setDialog('import')}>
            가져오기
          </button>
          {designFp && (
            <button
              type="button"
              className="btn sm ghost danger"
              onClick={() => {
                if (!confirmDialog(`${designFp.building} ${floorLabel(designFp.floor)} 도면을 지울까요? 배치표의 좌석 정보는 그대로 남습니다.`)) return;
                void run(() => api('DELETE', `/api/floorplans/${designFp.id}`), '층 도면을 지웠습니다.').then((r) => {
                  if (!r) return;
                  dirty.current = false;
                  setFloorsQ('');
                  fps.reload();
                });
              }}
            >
              층 삭제
            </button>
          )}
        </div>
      </div>
      <IssueStrip roster={roster.data} pid={pid} />
      {mode === 'design' ? (
        designFp ? (
          <Designer key={designFp.id} fp={designFp} usage={usage} onSaved={onSaved} onDirtyChange={(d) => (dirty.current = d)} />
        ) : (
          <Empty>층을 고르세요.</Empty>
        )
      ) : (
        <Board
          floors={shown}
          roster={roster.data}
          mode={mode}
          zoneFilter={zoneFilter}
          plan={mode === 'moves' ? planDetail.data : null}
          live={mode === 'live' ? (live.data ?? null) : null}
          onLiveSnapshot={(snapshot) => snapshot && live.setData((d) => (d ? { ...d, snapshot } : d))}
          reloadLive={live.reload}
          areas={cond.data?.areas ?? []}
          tz={project.settings.timezone}
          pid={pid}
          apply={apply}
          onAddEmployee={addEmployee}
          onShowFloors={(ids) => {
            const add = floors.filter((f) => ids.includes(floorId(f.building, f.floor))).map((f) => f.id);
            if (add.length) setFloorsQ([...new Set([...selIds, ...add])].join(','));
          }}
        />
      )}
      <DragGhost />
      {dialog === 'add' && (
        <AddFloorDialog
          pid={pid}
          floors={floors}
          rosterFloors={rosterFloors}
          onClose={() => setDialog(null)}
          onDone={(fp) => {
            fps.reload();
            setFloorsQ(String(fp.id));
            setModeQ('design');
          }}
        />
      )}
      {dialog === 'import' && <ImportDialog pid={pid} onClose={() => setDialog(null)} onDone={() => fps.reload()} />}
    </main>
  );
}

/** 도면과 맞지 않는 배치표 좌석 경고 */
function IssueStrip({ roster, pid }: { roster: RosterData; pid: number }) {
  const n = roster.issues.filter((i) => i.code === 'SEAT_NOT_ON_PLAN').length;
  const errors = roster.errorCount;
  if (!n && !errors) return null;
  return (
    <div className="issue-strip small">
      {n > 0 && <span className="warn-text">도면에 없는 좌석을 쓰는 배치 {n}건</span>}
      {errors > 0 && <span className="danger-text">배치표 오류 {errors}건 (같은 좌석에 두 명 등)</span>}
      <Link to={`/p/${pid}/roster?filter=issues`}>배치표에서 보기</Link>
    </div>
  );
}

interface RosterFloor {
  building: string;
  floor: string;
  zones: Set<string>;
  count: number;
  seats: Seat[];
}

function seatsByFloor(r: RosterData | null): Map<string, RosterFloor> {
  const m = new Map<string, RosterFloor>();
  if (!r) return m;
  const seen = new Set<string>();
  const add = (s: Seat) => {
    if (!seatComplete(s)) return;
    const k = seatKey(s);
    if (seen.has(k)) return;
    seen.add(k);
    const fk = floorId(s.building, s.floor);
    let f = m.get(fk);
    if (!f) m.set(fk, (f = { building: s.building, floor: s.floor, zones: new Set(), count: 0, seats: [] }));
    f.zones.add(normKey(s.zone));
    f.count++;
    f.seats.push(s);
  };
  for (const e of r.employees) {
    add(curSeatRaw(e));
    add(newSeatRaw(e));
  }
  for (const s of r.emptySeats) add(s);
  return new Map([...m].sort((a, b) => compareFloors(a[1], b[1])));
}

function AddFloorDialog(props: { pid: number; floors: FloorPlan[]; rosterFloors: Map<string, RosterFloor>; onClose: () => void; onDone: (fp: FloorPlan) => void }) {
  const { busy, run } = useAction();
  const buildings = [...new Set([...props.floors.map((f) => f.building), ...[...props.rosterFloors.values()].map((f) => f.building)])];
  const [building, setBuilding] = useState(buildings[0] ?? '');
  const [floor, setFloor] = useState('');
  const fk = floorId(building, floor);
  const roster = props.rosterFloors.get(fk);
  const exists = props.floors.some((f) => floorId(f.building, f.floor) === fk);
  const [start, setStart] = useState<'empty' | 'roster' | 'copy'>('empty');
  const [copyFrom, setCopyFrom] = useState(props.floors[0]?.id ?? 0);
  useEffect(() => {
    if (roster && start === 'empty') setStart('roster');
    if (!roster && start === 'roster') setStart('empty');
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [fk]);
  const submit = async () => {
    const body: Record<string, unknown> = { building, floor };
    if (start === 'roster' && roster) body.doc = generateDoc(roster.seats);
    if (start === 'copy') body.copyFrom = copyFrom;
    const r = await run(() => post<{ floorplan: FloorPlan }>(`/api/projects/${props.pid}/floorplans`, body), '층 도면을 만들었습니다.');
    if (r) {
      props.onDone(r.floorplan);
      props.onClose();
    }
  };
  return (
    <Modal
      title="층 추가"
      onClose={props.onClose}
      foot={
        <>
          <button className="btn" onClick={props.onClose}>
            취소
          </button>
          <button className="btn primary" disabled={busy || !building.trim() || !floor.trim() || exists} onClick={() => void submit()}>
            만들기
          </button>
        </>
      }
    >
      <div className="col">
        <div className="row">
          <label className="field grow">
            <span>건물</span>
            <input className="input" list="fp-buildings" value={building} onChange={(e) => setBuilding(e.target.value)} placeholder="예: 본관" autoFocus />
            <datalist id="fp-buildings">
              {buildings.map((b) => (
                <option key={b} value={b} />
              ))}
            </datalist>
          </label>
          <label className="field" style={{ width: 90 }}>
            <span>층</span>
            <input className="input" value={floor} onChange={(e) => setFloor(e.target.value)} placeholder="예: 3" />
          </label>
        </div>
        {exists && <div className="notice warn">이 층 도면이 이미 있습니다.</div>}
        <div className="col" style={{ gap: 6 }}>
          <label className="check">
            <input type="radio" checked={start === 'empty'} onChange={() => setStart('empty')} /> 빈 도면
          </label>
          <label className={`check${roster ? '' : ' faint'}`}>
            <input type="radio" disabled={!roster} checked={start === 'roster'} onChange={() => setStart('roster')} /> 배치표 좌석으로 초안
            {roster ? ` (${roster.zones.size}개 구역, ${roster.count}석)` : ' (배치표에 이 층 좌석 없음)'}
          </label>
          <label className={`check${props.floors.length ? '' : ' faint'}`}>
            <input type="radio" disabled={!props.floors.length} checked={start === 'copy'} onChange={() => setStart('copy')} /> 다른 층 도면 복사 (같은 구조의 층)
          </label>
          {start === 'copy' && (
            <select className="input" value={copyFrom} onChange={(e) => setCopyFrom(Number(e.target.value))}>
              {props.floors.map((f) => (
                <option key={f.id} value={f.id}>
                  {f.building} {floorLabel(f.floor)} ({f.doc.seats.length}석)
                </option>
              ))}
            </select>
          )}
        </div>
      </div>
    </Modal>
  );
}

function ImportDialog(props: { pid: number; onClose: () => void; onDone: () => void }) {
  const { data } = useApi<{ projects: (Project & { employeeCount: number })[] }>('/api/projects');
  const { busy, run } = useAction();
  const others = (data?.projects ?? []).filter((p) => p.id !== props.pid);
  const [from, setFrom] = useState<number | null>(null);
  const submit = async () => {
    const r = await run(() => post<{ created: number; skipped: number }>(`/api/projects/${props.pid}/floorplans/import`, { fromProjectId: from }));
    if (!r) return;
    props.onDone();
    props.onClose();
    alertDone(r.created, r.skipped);
  };
  const toast = useToast();
  const alertDone = (c: number, s: number) => toast(`${c}개 층 도면을 가져왔습니다.${s ? ` 이미 있는 ${s}개 층은 건너뛰었습니다.` : ''}`);
  return (
    <Modal
      title="다른 프로젝트 도면 가져오기"
      onClose={props.onClose}
      foot={
        <>
          <button className="btn" onClick={props.onClose}>
            취소
          </button>
          <button className="btn primary" disabled={busy || !from} onClick={() => void submit()}>
            가져오기
          </button>
        </>
      }
    >
      <div className="col">
        <div className="small muted">지난 이사에서 그린 층 도면(배경 이미지 포함)을 복사합니다. 이 프로젝트에 이미 있는 층은 건너뜁니다.</div>
        {others.length ? (
          <select className="input" value={from ?? ''} onChange={(e) => setFrom(Number(e.target.value) || null)}>
            <option value="">프로젝트 고르기…</option>
            {others.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
          </select>
        ) : (
          <div className="faint">다른 프로젝트가 없습니다.</div>
        )}
      </div>
    </Modal>
  );
}
