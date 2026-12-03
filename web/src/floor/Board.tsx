/**
 * 배치 보드: 여러 층 도면을 한 화면에 쌓아 보여 주고
 *  - AS-IS / TO-BE: 직원을 목록이나 좌석에서 끌어 좌석에 놓는다(사람이 있으면 맞바꿈)
 *  - 이동: 현재 자리 → 새 자리를 화살표로, 이동 계획이 있으면 시간대별로 재생한다
 *  - 당일 현황: 확정 계획의 실제 진행(비움·도착 기록)을 좌석 색으로, 지금 움직이는 이동을 화살표로
 */
import { memo, useEffect, useMemo, useRef, useState } from 'react';
import { confirmDialog, Link, StatusBadge, useInterval } from '../lib.tsx';
import type { LiveData } from '../pages/Live.tsx';
import type { PlanDetail } from '../pages/Plan.tsx';
import { liveDetail, RecordDialog, STATUS_ORDER, stepLabel, useRecord } from '../progress.tsx';
import type { RosterData } from '../pages/Roster.tsx';
import {
  changesToPatches,
  dropChanges,
  effectiveSeat,
  floorId,
  inversePatches,
  placedSeats,
  type FloorPlan,
  type FpRoom,
  type FpZone,
  type PlacedSeat,
  type SeatChange,
  type SeatPatch,
  type Side,
} from '../../../shared/floorplan.ts';
import { floorLabel, KIND_LABEL, normKey, parseKindInput, seatKey, seatLabel } from '../../../shared/seats.ts';
import { STATUS_LABEL } from '../../../shared/timeline.ts';
import { fmtRange, fmtTime } from '../../../shared/time.ts';
import type { Employee, EmployeeKind, Interval, LiveEmployee, LiveSnapshot, LiveStatus, PlanItem, Seat, StagingArea } from '../../../shared/types.ts';
import { beginDrag, useDrag } from './drag.tsx';
import { ARROW_COLORS, ARROW_DEFS, curvePath, RoomShape, SeatGlyph, shortName, ZoneFrame } from './shapes.tsx';
import { Viewport, type Box, type ViewportHandle } from './Viewport.tsx';

export type BoardMode = 'asis' | 'tobe' | 'moves' | 'live';
export type Patch = { id: number; patch: SeatPatch };

const HL = ['d1', 'd2', 'd3'] as const;

interface FloorView {
  fp: FloorPlan;
  dx: number;
  dy: number;
  box: Box;
  zones: FpZone[];
  rooms: FpRoom[];
  seats: PlacedSeat[];
}

type LiveCls = `lv_${LiveStatus}`;
type Cls = 'empty' | 'stay' | 'out' | 'leave' | 'in' | 'newhire' | 'freed' | 'done' | 'moving' | 'wait' | 'blocked' | 'pending' | 'err' | LiveCls;
const lvCls = (s: LiveStatus): LiveCls => `lv_${s}`;
const CLS_LABEL: Record<Cls, string> = {
  ...(Object.fromEntries(Object.entries(STATUS_LABEL).map(([k, v]) => [`lv_${k}`, v])) as Record<LiveCls, string>),
  empty: '빈 좌석',
  stay: '유지',
  out: '다른 자리로 이동',
  leave: '비우기만',
  in: '옮겨 오는 직원',
  newhire: '신규 입주',
  freed: '비워지는 좌석',
  done: '이동 완료',
  moving: '지금 이동',
  wait: '이동 전',
  blocked: '배정 불가',
  pending: '들어올 예정',
  err: '확인 필요',
};
const LEGEND: Record<BoardMode, Cls[]> = {
  asis: ['stay', 'out', 'leave', 'empty'],
  tobe: ['stay', 'in', 'newhire', 'freed', 'empty'],
  moves: ['stay', 'in', 'newhire', 'freed', 'empty'],
  live: ['lv_delayed', 'lv_ready', 'lv_waiting', 'lv_in_progress', 'lv_staged', 'lv_scheduled', 'lv_done', 'stay', 'empty'],
};
/** 당일 현황에서 화살표로 보여 줄(지금 움직이는) 상태 */
const LIVE_ACTIVE = new Set<LiveStatus>(['ready', 'in_progress', 'staged', 'delayed']);
const LIVE_ARROW: Partial<Record<LiveStatus, string>> = { ready: 'move', in_progress: 'info', staged: 'stage', delayed: 'late' };
const LEGEND_TIME: Cls[] = ['stay', 'wait', 'moving', 'done', 'pending', 'blocked', 'empty'];

interface SeatView {
  cls: Cls;
  label: string;
  sub?: string;
  empId: number | null;
  conflict: boolean;
  dept: string;
  /** 당일 현황: 들어올 사람(아직 도착 전) */
  pending?: boolean;
}

type Phase = 'before' | 'out' | 'staged' | 'in' | 'done' | 'blocked';
function phaseAt(it: PlanItem, t: number): Phase {
  if (it.mode === 'blocked') return 'blocked';
  const start = it.vacateStart ?? it.moveInStart!;
  const end = it.moveInEnd ?? it.vacateEnd!;
  if (t < start) return 'before';
  if (t >= end) return 'done';
  if (it.mode === 'direct') return it.kind === 'new' ? 'in' : 'out';
  if (it.vacateEnd !== null && t < it.vacateEnd) return 'out';
  if (it.moveInStart !== null && t >= it.moveInStart) return 'in';
  return 'staged';
}

export function Board(props: {
  floors: FloorPlan[];
  roster: RosterData;
  mode: BoardMode;
  zoneFilter: Set<string> | null;
  plan: PlanDetail | null;
  /** 당일 현황 모드의 진행 상황 */
  live?: LiveData | null;
  onLiveSnapshot?: (s: LiveSnapshot | undefined) => void;
  reloadLive?: () => void;
  areas: StagingArea[];
  tz: string;
  pid: number;
  apply: (patches: Patch[]) => Promise<boolean>;
  onAddEmployee: (e: { name: string; empNo: string; dept: string }) => Promise<boolean>;
  /** 보이지 않는 층을 함께 보이게 한다 */
  onShowFloors?: (floorIds: string[]) => void;
}) {
  const { floors, roster, mode, plan, tz } = props;
  const vp = useRef<ViewportHandle>(null);
  const [focusId, setFocusId] = useState<number | null>(null);
  const [hoverKey, setHoverKey] = useState<string | null>(null);
  const [hl, setHl] = useState<string[]>([]);
  const [arrows, setArrows] = useState<'all' | 'focus' | 'off'>('focus');
  const [usePlan, setUsePlan] = useState(true);
  const [ti, setTi] = useState<number | null>(null);
  const [playing, setPlaying] = useState(false);
  const undo = useRef<{ label: string; patches: Patch[]; inverse: Patch[] }[]>([]);
  const redo = useRef<{ label: string; patches: Patch[]; inverse: Patch[] }[]>([]);
  const [, setHist] = useState(0);
  const [busy, setBusy] = useState(false);

  useEffect(() => setArrows(mode === 'moves' || mode === 'live' ? 'all' : 'focus'), [mode]);
  const side: Side = mode === 'asis' ? 'cur' : 'new';
  const editable = mode === 'asis' || mode === 'tobe';
  const live = mode === 'live' ? (props.live ?? null) : null;
  const liveBy = useMemo(() => (live ? new Map(live.snapshot.employees.map((l) => [l.employeeId, l])) : null), [live]);
  const { busy: recBusy, record } = useRecord(props.pid);
  const [recId, setRecId] = useState<number | null>(null);

  const emps = roster.employees;
  const kinds = roster.kinds;
  const empById = useMemo(() => new Map(emps.map((e) => [e.id, e])), [emps]);

  // ---- 층 배치: 위층이 위로 오게 쌓는다
  const layout = useMemo(() => {
    const out: FloorView[] = [];
    let cursor = 0;
    for (const fp of floors) {
      const zones = props.zoneFilter ? fp.doc.zones.filter((z) => props.zoneFilter!.has(normKey(z.name))) : fp.doc.zones;
      const zoneIds = new Set(zones.map((z) => z.id));
      const rooms = props.zoneFilter ? [] : fp.doc.rooms;
      const all = placedSeats(fp.building, fp.floor, fp.doc).filter((s) => zoneIds.has(s.zone.id));
      const boxes: Box[] = [...zones, ...rooms];
      let box: Box;
      if (boxes.length) {
        const x = Math.min(...boxes.map((b) => b.x));
        const y = Math.min(...boxes.map((b) => b.y));
        box = { x, y, w: Math.max(...boxes.map((b) => b.x + b.w)) - x, h: Math.max(...boxes.map((b) => b.y + b.h)) - y };
      } else box = { x: 0, y: 0, w: fp.doc.width, h: fp.doc.height };
      if (!props.zoneFilter && fp.doc.background && fp.bgMime) {
        const b = fp.doc.background;
        const x = Math.min(box.x, b.x);
        const y = Math.min(box.y, b.y);
        box = { x, y, w: Math.max(box.x + box.w, b.x + b.w) - x, h: Math.max(box.y + box.h, b.y + b.h) - y };
      }
      const dy = cursor + 70 - box.y;
      const dx = -box.x;
      out.push({ fp, dx, dy, box: { x: 0, y: cursor + 70, w: box.w, h: box.h }, zones, rooms, seats: all });
      cursor += 70 + box.h + 90;
    }
    const W = Math.max(400, ...out.map((f) => f.box.w));
    // 오른쪽에 다른 층·구역 표시 자리
    return { floors: out, bounds: { x: -30, y: 0, w: W + 280, h: cursor - 50 } };
  }, [floors, props.zoneFilter]);

  /** 화면에 보이는 좌석 위치 */
  const seatPos = useMemo(() => {
    const m = new Map<string, { x: number; y: number; floor: number; seat: Seat; ps: PlacedSeat }>();
    layout.floors.forEach((f, i) => {
      for (const s of f.seats) m.set(s.key, { x: s.cx + f.dx, y: s.cy + f.dy, floor: i, seat: s.seat, ps: s });
    });
    return m;
  }, [layout]);

  // ---- 점유
  const occ = useMemo(() => {
    const cur = new Map<string, Employee[]>();
    const next = new Map<string, Employee[]>();
    const add = (m: Map<string, Employee[]>, s: Seat | null, e: Employee) => {
      if (!s) return;
      const k = seatKey(s);
      m.set(k, [...(m.get(k) ?? []), e]);
    };
    for (const e of emps) {
      add(cur, effectiveSeat(e, kinds[e.id], 'cur'), e);
      add(next, effectiveSeat(e, kinds[e.id], 'new'), e);
    }
    return { cur, next };
  }, [emps, kinds]);

  const depts = useMemo(() => [...new Set(emps.map((e) => e.dept.trim()).filter(Boolean))].sort((a, b) => a.localeCompare(b, 'ko')), [emps]);

  // ---- 계획(이동 보기)
  const planItems = useMemo(() => (mode === 'live' ? (live?.plan?.items ?? null) : plan && usePlan ? plan.plan.items : null), [mode, live, plan, usePlan]);
  const itemBy = useMemo(() => new Map((planItems ?? []).map((i) => [i.employeeId, i])), [planItems]);
  const slots = useMemo<Interval[]>(() => {
    if (!plan || !planItems) return [];
    const m = plan.plan.metrics;
    if (m.startAt === null || m.endAt === null) return [];
    return plan.slots.filter((s) => s.start >= m.startAt! && s.start < m.endAt!);
  }, [plan, planItems]);
  const timeline = mode === 'moves' && slots.length > 0 && ti !== null;
  const t = timeline ? (slots[Math.min(ti!, slots.length - 1)]?.start ?? 0) : 0;
  useEffect(() => {
    setTi(null);
    setPlaying(false);
  }, [plan?.plan.id, usePlan]);
  useInterval(() => {
    if (!playing || !slots.length) return;
    setTi((x) => {
      const n = (x ?? -1) + 1;
      if (n >= slots.length) {
        setPlaying(false);
        return slots.length - 1;
      }
      return n;
    });
  }, 1100);

  const planSeat = useMemo(() => {
    const into = new Map<string, PlanItem>();
    const outOf = new Map<string, PlanItem>();
    for (const it of planItems ?? []) {
      if (it.to) into.set(seatKey(it.to), it);
      if (it.from) outOf.set(seatKey(it.from), it);
    }
    return { into, outOf };
  }, [planItems]);

  // ---- 좌석 표시
  const view = (key: string, number: string): SeatView => {
    const mk = (cls: Cls, e: Employee | null, conflict = false, sub?: string): SeatView => ({
      cls,
      label: e ? shortName(e.name) : number,
      sub: e ? (sub ?? number) : undefined,
      empId: e?.id ?? null,
      conflict,
      dept: e?.dept.trim() ?? '',
    });
    if (mode === 'asis') {
      const list = occ.cur.get(key);
      const o = list?.[0];
      if (!o) return mk('empty', null);
      const k = kinds[o.id];
      return mk(k === 'stay' ? 'stay' : k === 'move' ? 'out' : k === 'leave' ? 'leave' : k === null ? 'err' : 'stay', o, list!.length > 1);
    }
    if (liveBy) {
      // 들어올 사람이 도착했으면 그 사람, 아직 앉아 있는 사람이 있으면 그 사람의 상태, 비었으면 들어올 사람(점선)
      const a = planSeat.into.get(key);
      const b = planSeat.outOf.get(key);
      const la = a && a.kind !== 'leave' ? liveBy.get(a.employeeId) : undefined;
      const lb = b && b.kind !== 'new' ? liveBy.get(b.employeeId) : undefined;
      const ea = a ? (empById.get(a.employeeId) ?? null) : null;
      if (la && (la.status === 'done' || la.movedInAt !== null)) return mk('lv_done', ea);
      if (lb && lb.vacatedAt === null && lb.status !== 'done') return mk(lvCls(lb.status), empById.get(b!.employeeId) ?? null);
      if (la) return { ...mk(lvCls(la.status), ea), pending: true };
      const s = occ.next.get(key)?.find((e) => kinds[e.id] === 'stay' && !itemBy.has(e.id));
      if (s) return mk('stay', s);
      return mk('empty', null);
    }
    if (timeline) {
      const a = planSeat.into.get(key);
      const b = planSeat.outOf.get(key);
      const pa = a ? phaseAt(a, t) : null;
      const pb = b ? phaseAt(b, t) : null;
      const ea = a ? (empById.get(a.employeeId) ?? null) : null;
      const eb = b ? (empById.get(b.employeeId) ?? null) : null;
      if (a && pa === 'done') return mk('done', ea);
      if (a && pa === 'in') return mk('moving', ea);
      if (b && (pb === 'before' || pb === 'blocked')) return mk(pb === 'blocked' ? 'blocked' : 'wait', eb);
      if (b && pb === 'out') return mk('moving', eb);
      const s = occ.next.get(key)?.find((e) => kinds[e.id] === 'stay');
      if (s && !b) return mk('stay', s);
      if (a) return { ...mk('pending', ea), label: number, sub: ea ? shortName(ea.name) : undefined };
      return mk('empty', null);
    }
    const list = occ.next.get(key);
    const o = list?.[0];
    if (!o) return mk(occ.cur.has(key) ? 'freed' : 'empty', null);
    const k = kinds[o.id];
    return mk(k === 'stay' ? 'stay' : k === 'new' ? 'newhire' : k === null ? 'err' : 'in', o, list!.length > 1);
  };

  const hlIndex = (dept: string) => (hl.length ? hl.indexOf(dept) : -1);

  const seatLayer = useMemo(
    () =>
      layout.floors.map((f) => (
        <g key={f.fp.id} transform={`translate(${f.dx},${f.dy})`}>
          {f.seats.map((s) => {
            const v = view(s.key, s.fp.number);
            const h = hl.length ? hlIndex(v.dept) : -1;
            const cls = [`st-${v.cls}`, v.pending ? 'lv-pending' : '', v.conflict ? 'st-conflict' : '', h >= 0 ? `hl ${HL[h]}` : hl.length ? 'dim' : '', v.empId !== null && v.empId === focusId ? 'focus' : '', editable && v.empId !== null ? 'grab' : '']
              .filter(Boolean)
              .join(' ');
            const e = v.empId !== null ? empById.get(v.empId) : null;
            return (
              <SeatGlyph
                key={s.fp.id}
                x={s.x}
                y={s.y}
                w={s.fp.w}
                h={s.fp.h}
                rot={s.fp.rot}
                label={v.label}
                sub={v.sub}
                className={cls}
                drop={editable ? `seat:${s.key}` : undefined}
                seatKey={s.key}
                title={`${s.zone.name}-${s.fp.number}${e ? ` · ${e.name}${e.dept ? ` (${e.dept})` : ''}` : ''} · ${CLS_LABEL[v.cls]}${v.pending ? ' · 들어올 예정(도착 전)' : ''}${v.conflict ? ' · 같은 좌석에 여러 명' : ''}`}
              />
            );
          })}
        </g>
      )),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [layout, occ, kinds, mode, timeline, t, planSeat, liveBy, itemBy, hl, focusId, editable, empById],
  );

  // ---- 화살표
  interface Arrow {
    id: number;
    x1: number;
    y1: number;
    x2: number;
    y2: number;
    color: string;
    dashed: boolean;
    strong: boolean;
  }
  const chainIds = useMemo(() => {
    // 선택한 직원 앞뒤로 자리를 기다리는 사슬
    const ids = new Set<number>();
    if (focusId === null) return ids;
    ids.add(focusId);
    const nextOf = (e: Employee) => {
      const n = effectiveSeat(e, kinds[e.id], 'new');
      return n ? occ.cur.get(seatKey(n))?.[0] : undefined;
    };
    const prevOf = (e: Employee) => {
      const c = effectiveSeat(e, kinds[e.id], 'cur');
      return c ? occ.next.get(seatKey(c))?.find((x) => x.id !== e.id) : undefined;
    };
    for (const step of [nextOf, prevOf]) {
      let e = empById.get(focusId);
      for (let i = 0; e && i < 50; i++) {
        const n = step(e);
        if (!n || n.id === e.id || ids.has(n.id)) break;
        if (kinds[n.id] === 'stay') break;
        ids.add(n.id);
        e = n;
      }
    }
    return ids;
  }, [focusId, occ, kinds, empById]);

  const { arrowList, portals } = useMemo(() => {
    const out: Arrow[] = [];
    const portalMap = new Map<string, { x: number; y: number; label: string; n: number; dir: 'out' | 'in' }>();
    if (arrows === 'off' && focusId === null) return { arrowList: out, portals: [] };
    const movers: { id: number; from: Seat | null; to: Seat | null; staged: boolean; phase: Phase | null; live?: LiveStatus }[] = [];
    if ((mode === 'moves' || mode === 'live') && planItems) {
      for (const it of planItems)
        if (it.kind === 'move')
          movers.push({ id: it.employeeId, from: it.from, to: it.to, staged: it.mode === 'staged', phase: timeline ? phaseAt(it, t) : null, live: liveBy?.get(it.employeeId)?.status });
    } else {
      for (const e of emps) {
        if (kinds[e.id] !== 'move') continue;
        movers.push({ id: e.id, from: effectiveSeat(e, 'move', 'cur'), to: effectiveSeat(e, 'move', 'new'), staged: false, phase: null });
      }
    }
    for (const m of movers) {
      const focused = chainIds.has(m.id);
      if (arrows !== 'all' && !focused) continue;
      if (timeline && !focused && m.phase !== 'out' && m.phase !== 'in' && m.phase !== 'staged') continue;
      if (mode === 'live' && !focused && !(m.live && LIVE_ACTIVE.has(m.live))) continue;
      const e = empById.get(m.id);
      const h = hl.length && e ? hlIndex(e.dept.trim()) : -1;
      if (hl.length && h < 0 && !focused) continue;
      const a = m.from ? seatPos.get(seatKey(m.from)) : undefined;
      const b = m.to ? seatPos.get(seatKey(m.to)) : undefined;
      if (!a && !b) continue;
      const color = focused
        ? m.id === focusId
          ? 'hl'
          : 'move'
        : mode === 'live' && m.live
          ? (LIVE_ARROW[m.live] ?? 'faint')
          : m.staged
            ? 'stage'
            : h >= 0
              ? HL[h]
              : m.phase === 'done'
                ? 'faint'
                : 'move';
      const strong = focused || m.phase === 'out' || m.phase === 'in' || m.live === 'delayed' || m.live === 'ready';
      let p1: { x: number; y: number } | undefined = a;
      let p2: { x: number; y: number } | undefined = b;
      // 보이지 않는 층과 오가는 이동은 층 옆 표시로
      if (!a || !b) {
        const known = (a ?? b)!;
        const other = (a ? m.to : m.from)!;
        const f = layout.floors[known.floor];
        const dir = a ? 'out' : 'in';
        const sameFloor = floorId(other.building, other.floor) === floorId(f.fp.building, f.fp.floor);
        const label = sameFloor ? `같은 층 ${other.zone} 구역` : `${other.building} ${floorLabel(other.floor)}`;
        const key = `${known.floor}|${dir}|${label}`;
        let p = portalMap.get(key);
        if (!p) {
          const n = [...portalMap.values()].filter((q) => q.y >= f.box.y && q.y <= f.box.y + f.box.h).length;
          p = { x: f.box.x + f.box.w + 70, y: f.box.y + 30 + n * 44, label, n: 0, dir };
          portalMap.set(key, p);
        }
        p.n++;
        p1 = a ?? p;
        p2 = b ?? p;
      }
      out.push({ id: m.id, x1: p1!.x, y1: p1!.y, x2: p2!.x, y2: p2!.y, color, dashed: m.staged, strong });
    }
    // 강조한 화살표가 위에
    return { arrowList: out.sort((x, y) => Number(x.strong) - Number(y.strong)), portals: [...portalMap.values()] };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [arrows, mode, planItems, liveBy, emps, kinds, chainIds, focusId, timeline, t, hl, seatPos, layout, empById]);

  // ---- 끌어 놓기
  const drop = async (empId: number, target: string | null) => {
    let seat: Seat | null;
    if (target?.startsWith('seat:')) {
      const p = seatPos.get(target.slice(5));
      if (!p) return;
      seat = p.seat;
    } else if (target === 'unassign') seat = null;
    else return;
    const changes = dropChanges(emps, kinds, side, empId, seat);
    if (!changes.length) return;
    const e = empById.get(empId)!;
    const other = changes[1] ? empById.get(changes[1].employeeId) : null;
    const label = seat === null ? `${e.name} ${mode === 'asis' ? 'AS-IS' : 'TO-BE'} 자리 비움` : other ? `${e.name} ↔ ${other.name} 자리 맞바꿈` : `${e.name} → ${seat.zone}-${seat.number}`;
    await run(changes, label);
    setFocusId(empId);
  };
  const run = async (changes: SeatChange[] | Patch[], label: string) => {
    const patches: Patch[] = changes.length && 'side' in changes[0] ? changesToPatches(emps, changes as SeatChange[]) : (changes as Patch[]);
    if (!patches.length) return;
    const inverse = inversePatches(emps, patches);
    setBusy(true);
    const ok = await props.apply(patches);
    setBusy(false);
    if (!ok) return;
    undo.current.push({ label, patches, inverse });
    if (undo.current.length > 100) undo.current.shift();
    redo.current = [];
    setHist((x) => x + 1);
  };
  const doUndo = async () => {
    const u = undo.current.pop();
    if (!u) return;
    setBusy(true);
    const ok = await props.apply(u.inverse);
    setBusy(false);
    if (ok) redo.current.push(u);
    else undo.current.push(u);
    setHist((x) => x + 1);
  };
  const doRedo = async () => {
    const r = redo.current.pop();
    if (!r) return;
    setBusy(true);
    const ok = await props.apply(r.patches);
    setBusy(false);
    if (ok) undo.current.push(r);
    else redo.current.push(r);
    setHist((x) => x + 1);
  };
  useEffect(() => {
    const on = (e: KeyboardEvent) => {
      if ((e.target as HTMLElement).closest('input, textarea, select')) return;
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'z') {
        e.preventDefault();
        void (e.shiftKey ? doRedo() : doUndo());
      } else if (e.key === 'Escape') setFocusId(null);
    };
    window.addEventListener('keydown', on);
    return () => window.removeEventListener('keydown', on);
  });

  const startEmpDrag = (e: React.PointerEvent, emp: Employee) => {
    if (!editable) return;
    beginDrag(e, {
      payload: { employeeId: emp.id },
      label: (
        <span className="emp-chip on">
          <b>{emp.name}</b> <span className="muted">{emp.dept}</span>
        </span>
      ),
      onDrop: (d) => void drop(emp.id, d.target),
    });
  };

  const onSvgDown = (e: React.PointerEvent<SVGSVGElement>) => {
    const key = (e.target as Element).closest('[data-seat]')?.getAttribute('data-seat');
    if (!key) return;
    const p = seatPos.get(key);
    const v = view(key, p?.ps.fp.number ?? '');
    if (v.empId !== null) {
      setFocusId(v.empId);
      const emp = empById.get(v.empId);
      if (emp && editable) startEmpDrag(e, emp);
    } else setFocusId(null);
  };

  const focusOn = (id: number) => {
    setFocusId(id);
    const e = empById.get(id);
    if (!e) return;
    const it = mode === 'live' ? itemBy.get(id) : undefined;
    // 당일 현황: 아직 비우지 않았으면 지금 자리, 비웠으면 새 자리
    const s = it
      ? (liveBy?.get(id)?.vacatedAt == null && it.from ? it.from : (it.to ?? it.from))
      : (effectiveSeat(e, kinds[id], side) ?? effectiveSeat(e, kinds[id], side === 'cur' ? 'new' : 'cur'));
    const p = s ? seatPos.get(seatKey(s)) : undefined;
    if (p) vp.current?.centerOn(p.x, p.y, 1.2);
  };

  // TO-BE 미배정 → 현재 자리 유지
  const unassignedWithSeat = useMemo(
    () => emps.filter((e) => !effectiveSeat(e, kinds[e.id], 'new') && effectiveSeat(e, kinds[e.id], 'cur') && parseKindInput(e.kindInput) !== 'leave'),
    [emps, kinds],
  );
  const fillStay = () => {
    if (
      !confirmDialog(
        `TO-BE 자리가 없는 ${unassignedWithSeat.length}명을 지금 자리에 그대로 둡니다(유지).\n지금은 이 사람들이 ‘비우기만’(퇴사·전출 등으로 자리를 비움)으로 처리되어 있습니다. 실제로 자리를 비우는 사람이 있으면 나중에 그 사람만 왼쪽 목록에 끌어 놓으세요.\n\n계속할까요? (되돌리기 가능)`,
      )
    )
      return;
    const changes: SeatChange[] = unassignedWithSeat.map((e) => ({ employeeId: e.id, side: 'new', seat: effectiveSeat(e, kinds[e.id], 'cur') }));
    void run(changes, `TO-BE 미배정 ${changes.length}명을 현재 자리에 유지`);
  };

  const counts = useMemo(() => {
    const c: Partial<Record<Cls, number>> = {};
    for (const f of layout.floors)
      for (const s of f.seats) {
        const v = view(s.key, s.fp.number);
        c[v.cls] = (c[v.cls] ?? 0) + 1;
      }
    return c;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [layout, occ, kinds, mode, timeline, t, planSeat, liveBy]);

  const allSlotOps = useMemo(() => {
    if (!timeline || !planItems) return [];
    return planItems
      .map((it) => ({ it, ph: phaseAt(it, t) }))
      .filter((x) => x.ph === 'out' || x.ph === 'in')
      .sort((a, b) => a.it.seq - b.it.seq);
  }, [timeline, planItems, t]);
  const curSlotOps = useMemo(
    () => allSlotOps.filter(({ it }) => (it.from && seatPos.has(seatKey(it.from))) || (it.to && seatPos.has(seatKey(it.to)))),
    [allSlotOps, seatPos],
  );
  const stagedNow = useMemo(() => (timeline && planItems ? planItems.filter((it) => phaseAt(it, t) === 'staged') : []), [timeline, planItems, t]);

  const legend = timeline ? LEGEND_TIME : LEGEND[mode];
  const focus = focusId !== null ? (empById.get(focusId) ?? null) : null;
  const nameOf = (id: number | null) => (id === null ? '' : (empById.get(id)?.name ?? `#${id}`));
  const mark = (id: number, field: 'vacated' | 'movedIn') => record(id, field, true).then((r) => props.onLiveSnapshot?.(r?.snapshot));
  const recItem = recId !== null ? itemBy.get(recId) : undefined;
  // 고른 직원의 자리가 지금 안 보이는 층에 있으면 그 층을 열 수 있게
  const shownFloors = new Set(layout.floors.map((f) => floorId(f.fp.building, f.fp.floor)));
  const hiddenFloors = (() => {
    if (!focus) return [];
    const it = itemBy.get(focus.id);
    const seats = [it?.from, it?.to, effectiveSeat(focus, kinds[focus.id], 'cur'), effectiveSeat(focus, kinds[focus.id], 'new')].filter((x): x is Seat => !!x);
    if (seats.some((x) => seatPos.has(seatKey(x)))) return [];
    const m = new Map<string, string>();
    for (const x of seats) if (!shownFloors.has(floorId(x.building, x.floor))) m.set(floorId(x.building, x.floor), `${x.building} ${floorLabel(x.floor)}`);
    return [...m];
  })();
  const recenter = useRef(false);
  useEffect(() => {
    if (!recenter.current || focusId === null) return;
    recenter.current = false;
    focusOn(focusId);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [seatPos]);

  return (
    <div className="board">
      <EmployeePanel
        emps={emps}
        kinds={kinds}
        mode={mode}
        side={side}
        focusId={focusId}
        onFocus={focusOn}
        onDragStart={startEmpDrag}
        itemBy={itemBy}
        live={liveBy}
        tz={tz}
        onAdd={props.onAddEmployee}
        visibleKeys={seatPos}
      />
      <section className="fp-main">
        <div className="fp-toolbar">
          <select className="input sm" value="" onChange={(e) => e.target.value && setHl((h) => (h.includes(e.target.value) ? h : [...h, e.target.value].slice(-3)))} aria-label="부서 강조">
            <option value="">부서 강조 (최대 3개)…</option>
            {depts.map((d) => (
              <option key={d} value={d}>
                {d}
              </option>
            ))}
          </select>
          {hl.map((d, i) => (
            <button key={d} type="button" className={`chip on hl-chip ${HL[i]}`} onClick={() => setHl((h) => h.filter((x) => x !== d))} title="강조 끄기">
              <i className={`swatch ${HL[i]}`} />
              {d} ✕
            </button>
          ))}
          <div className="seg">
            {(
              [
                ['all', '화살표 모두'],
                ['focus', '선택한 사람만'],
                ['off', '끄기'],
              ] as const
            ).map(([k, l]) => (
              <button key={k} type="button" className={`btn sm ${arrows === k ? 'on' : ''}`} onClick={() => setArrows(k)}>
                {l}
              </button>
            ))}
          </div>
          {mode === 'tobe' && unassignedWithSeat.length > 0 && (
            <button type="button" className="btn sm" onClick={fillStay} disabled={busy} title="TO-BE 자리가 없는 직원을 지금 자리에 그대로 둡니다. 그다음 옮길 사람만 끌어 놓으세요.">
              TO-BE 없는 {unassignedWithSeat.length}명 현재 자리 유지
            </button>
          )}
          <div className="grow" />
          {editable && (
            <>
              <button type="button" className="btn sm" onClick={() => void doUndo()} disabled={busy || !undo.current.length} title={undo.current.length ? `되돌리기: ${undo.current[undo.current.length - 1].label}` : '되돌리기'}>
                ↶ 되돌리기
              </button>
              <button type="button" className="btn sm" onClick={() => void doRedo()} disabled={busy || !redo.current.length} title="다시 실행">
                ↷
              </button>
            </>
          )}
        </div>
        {mode === 'moves' && <PlanBar plan={plan} usePlan={usePlan} setUsePlan={setUsePlan} pid={props.pid} />}
        {mode === 'live' && <LiveBar live={props.live ?? null} pid={props.pid} tz={tz} />}
        <Viewport
          ref={vp}
          bounds={layout.bounds}
          fitKey={`b${floors.map((f) => f.id).join(',')}|${[...(props.zoneFilter ?? [])].join(',')}`}
          className="board-vp"
          panWhen={(e) => !(e.target as Element).closest('[data-seat]')}
          onBackgroundClick={() => setFocusId(null)}
          onPointerDown={onSvgDown}
          onPointerOver={(e) => setHoverKey((e.target as Element).closest('[data-seat]')?.getAttribute('data-seat') ?? null)}
          onPointerLeave={() => setHoverKey(null)}
          defs={ARROW_DEFS}
          hud={
            <div className="legend">
              {legend.map((c) => (
                <span key={c} className="legend-item">
                  <svg width="16" height="12" className={`st-${c}`}>
                    <rect className="seat-desk" x="1" y="1" width="14" height="10" rx="2" />
                  </svg>
                  {CLS_LABEL[c]} <span className="num muted">{counts[c] ?? 0}</span>
                </span>
              ))}
              {mode === 'live' && (
                <span className="legend-item">
                  <svg width="16" height="12" className="st-lv_ready lv-pending seat-g">
                    <rect className="seat-desk" x="1" y="1" width="14" height="10" rx="2" />
                  </svg>
                  점선: 들어올 사람(도착 전)
                </span>
              )}
            </div>
          }
        >
          {layout.floors.map((f) => (
            <FloorBack key={f.fp.id} f={f} showBg={!props.zoneFilter} />
          ))}
          {seatLayer}
          <g pointerEvents="none">
            {arrowList.map((a) => (
              <path
                key={a.id}
                d={curvePath(a.x1, a.y1, a.x2, a.y2)}
                className={`arrow-path${a.strong ? ' strong' : ''}`}
                stroke={ARROW_COLORS[a.color]}
                strokeDasharray={a.dashed ? '6 4' : undefined}
                markerEnd={`url(#ah-${a.color})`}
              />
            ))}
            {portals.map((p, i) => (
              <g key={i} className="portal">
                <rect x={p.x - 6} y={p.y - 15} width={170} height={30} rx={15} />
                <text x={p.x + 8} y={p.y} dominantBaseline="central">
                  {p.dir === 'out' ? '→ ' : '← '}
                  {p.label} {p.n}명
                </text>
              </g>
            ))}
            <DropHi seatPos={seatPos} />
          </g>
        </Viewport>
        {mode === 'moves' && slots.length > 0 && (
          <Timeline
            slots={slots}
            ti={ti}
            setTi={(v) => {
              setTi(v);
              setPlaying(false);
            }}
            playing={playing}
            setPlaying={(p) => {
              if (p && (ti === null || ti >= slots.length - 1)) setTi(0);
              setPlaying(p);
            }}
            tz={tz}
            ops={allSlotOps.length}
          />
        )}
      </section>
      <aside className="fp-side props">
        {focus ? (
          <EmpDetail
            e={focus}
            kind={kinds[focus.id]}
            item={itemBy.get(focus.id) ?? null}
            tz={tz}
            chain={[...chainIds].filter((id) => id !== focus.id).map((id) => empById.get(id)!).filter(Boolean)}
            occ={occ}
            kinds={kinds}
            editable={editable}
            busy={busy}
            extra={
              <>
                {hiddenFloors.length > 0 && props.onShowFloors && (
                  <div className="notice info small row" style={{ flexWrap: 'wrap' }}>
                    자리가 지금 보이지 않는 층에 있습니다.
                    {hiddenFloors.map(([id, label]) => (
                      <button
                        key={id}
                        type="button"
                        className="btn sm"
                        onClick={() => {
                          recenter.current = true;
                          props.onShowFloors!([id]);
                        }}
                      >
                        {label} 함께 보기
                      </button>
                    ))}
                  </div>
                )}
                {mode === 'live' && liveBy && (
                  <LiveBox
                    le={liveBy.get(focus.id)}
                    it={itemBy.get(focus.id)}
                    name={nameOf}
                    tz={tz}
                    busy={recBusy}
                    onMark={(f) => void mark(focus.id, f)}
                    onEdit={() => setRecId(focus.id)}
                    onFocus={focusOn}
                  />
                )}
              </>
            }
            onClear={(s) => void run(dropChanges(emps, kinds, s, focus.id, null), `${focus.name} ${s === 'cur' ? 'AS-IS' : 'TO-BE'} 자리 비움`)}
            onStay={() => void run([{ employeeId: focus.id, side: 'new', seat: effectiveSeat(focus, kinds[focus.id], 'cur') }], `${focus.name} 현재 자리 유지`)}
            onFocus={focusOn}
            onClose={() => setFocusId(null)}
            areas={props.areas}
          />
        ) : (
          <Summary
            mode={mode}
            hoverKey={hoverKey}
            seatPos={seatPos}
            occ={occ}
            kinds={kinds}
            timeline={timeline}
            t={t}
            tz={tz}
            ops={curSlotOps}
            otherOps={allSlotOps.length - curSlotOps.length}
            staged={stagedNow}
            empById={empById}
            areas={props.areas}
            onFocus={focusOn}
            undoLabel={undo.current.length ? undo.current[undo.current.length - 1].label : null}
            extra={mode === 'live' ? <LiveSummary live={props.live ?? null} itemBy={itemBy} visible={seatPos} name={nameOf} tz={tz} pid={props.pid} onFocus={focusOn} /> : null}
          />
        )}
      </aside>
      {recId !== null && recItem && live && (
        <RecordDialog
          pid={props.pid}
          tz={tz}
          now={live.snapshot.now}
          name={nameOf(recId)}
          item={recItem}
          le={liveBy?.get(recId)}
          area={props.areas.find((a) => a.id === recItem.stagingAreaId)}
          onClose={() => setRecId(null)}
          onDone={() => props.reloadLive?.()}
        />
      )}
    </div>
  );
}

function DropHi({ seatPos }: { seatPos: Map<string, { x: number; y: number; ps: PlacedSeat }> }) {
  const d = useDrag();
  if (!d?.over?.startsWith('seat:')) return null;
  const p = seatPos.get(d.over.slice(5));
  if (!p) return null;
  return <rect className="drop-hi" x={p.x - p.ps.fp.w / 2 - 4} y={p.y - p.ps.fp.h / 2 - 4} width={p.ps.fp.w + 8} height={p.ps.fp.h + 8} rx={6} />;
}

const FloorBack = memo(function FloorBack({ f, showBg }: { f: FloorView; showBg: boolean }) {
  const bg = f.fp.doc.background;
  return (
    <g>
      <text className="floor-title" x={0} y={f.box.y - 22}>
        {f.fp.building} {floorLabel(f.fp.floor)}
      </text>
      <g transform={`translate(${f.dx},${f.dy})`}>
        {showBg && bg && f.fp.bgMime && (
          <image href={`/api/floorplans/${f.fp.id}/background?v=${f.fp.bgRev}`} x={bg.x} y={bg.y} width={bg.w} height={bg.h} opacity={Math.min(0.6, bg.opacity)} preserveAspectRatio="none" pointerEvents="none" />
        )}
        {f.rooms.map((r) => (
          <RoomShape key={r.id} r={r} />
        ))}
        {f.zones.map((z) => (
          <ZoneFrame key={z.id} z={z} />
        ))}
      </g>
    </g>
  );
});

function PlanBar({ plan, usePlan, setUsePlan, pid }: { plan: PlanDetail | null; usePlan: boolean; setUsePlan: (v: boolean) => void; pid: number }) {
  if (!plan)
    return (
      <div className="notice info row" style={{ margin: '0 12px 8px' }}>
        지금 배치표 기준의 이동(현재 자리 → 새 자리)을 보여 줍니다. <Link to={`/p/${pid}/plan`}>이동 계획</Link>을 만들면 누가 언제 움직이는지 시간대별로 재생할 수 있습니다.
      </div>
    );
  const p = plan.plan;
  return (
    <div className={`notice ${plan.stale && usePlan ? 'warn' : 'info'} row`} style={{ margin: '0 12px 8px' }}>
      <label className="check">
        <input type="checkbox" checked={usePlan} onChange={(e) => setUsePlan(e.target.checked)} /> 이동 계획 v{p.version} ({p.status === 'active' ? '확정' : '초안'}) 기준으로 보기
      </label>
      {plan.stale && usePlan && (
        <span>
          · 계획을 만든 뒤 배치가 바뀌었습니다. <Link to={`/p/${pid}/plan`}>다시 계산</Link>하세요.
        </span>
      )}
    </div>
  );
}

function Timeline(props: { slots: Interval[]; ti: number | null; setTi: (v: number | null) => void; playing: boolean; setPlaying: (p: boolean) => void; tz: string; ops: number }) {
  const { slots, ti } = props;
  const cur = ti !== null ? slots[Math.min(ti, slots.length - 1)] : null;
  return (
    <div className="timeline-bar">
      <button type="button" className="btn sm primary" onClick={() => props.setPlaying(!props.playing)} style={{ minWidth: 64 }}>
        {props.playing ? '❚❚ 멈춤' : '▶ 재생'}
      </button>
      <input
        type="range"
        className="grow"
        min={-1}
        max={slots.length - 1}
        value={ti ?? -1}
        onChange={(e) => {
          const v = Number(e.target.value);
          props.setTi(v < 0 ? null : v);
        }}
        aria-label="시간대"
      />
      <span className="num strong" style={{ minWidth: 150 }}>
        {cur ? `${fmtRange(cur.start, cur.end, props.tz)} · ${props.ops}건` : `시간대 ${slots.length}개 · ${fmtTime(slots[0].start, props.tz)}~${fmtTime(slots[slots.length - 1].end, props.tz)}`}
      </span>
      {ti !== null && (
        <button type="button" className="btn sm ghost" onClick={() => props.setTi(null)}>
          전체 보기
        </button>
      )}
    </div>
  );
}

const EmployeePanel = memo(function EmployeePanel(props: {
  emps: Employee[];
  kinds: Record<number, EmployeeKind | null>;
  mode: BoardMode;
  side: Side;
  focusId: number | null;
  onFocus: (id: number) => void;
  onDragStart: (e: React.PointerEvent, emp: Employee) => void;
  itemBy: Map<number, PlanItem>;
  live: Map<number, LiveEmployee> | null;
  tz: string;
  onAdd: (e: { name: string; empNo: string; dept: string }) => Promise<boolean>;
  visibleKeys: Map<string, unknown>;
}) {
  const { emps, kinds, mode, side, live } = props;
  const [q, setQ] = useState('');
  const [tab, setTab] = useState<'todo' | 'here' | 'all'>(mode === 'moves' ? 'here' : 'todo');
  useEffect(() => setTab(mode === 'moves' ? 'here' : 'todo'), [mode]);
  const [adding, setAdding] = useState(false);
  const d = useDrag();
  const editable = mode === 'asis' || mode === 'tobe';
  const planMode = mode === 'moves' || mode === 'live';
  const seatOf = (e: Employee, s: Side) => effectiveSeat(e, kinds[e.id], s);
  const isTodo = (e: Employee) =>
    live ? !!props.itemBy.get(e.id) && live.get(e.id)?.status !== 'done' : mode === 'moves' ? kinds[e.id] === 'move' || kinds[e.id] === 'new' : !seatOf(e, side);
  const onFloor = (e: Employee) => {
    const it = props.itemBy.get(e.id);
    return [seatOf(e, 'cur'), seatOf(e, 'new'), it?.from, it?.to].some((s) => s && props.visibleKeys.has(seatKey(s)));
  };
  const ql = q.trim().toLowerCase();
  const list = emps
    .filter((e) => (tab === 'todo' ? isTodo(e) : tab === 'here' ? onFloor(e) : true))
    .filter((e) => !ql || `${e.name} ${e.empNo} ${e.dept}`.toLowerCase().includes(ql));
  const rank = (e: Employee) => {
    const s = live?.get(e.id)?.status;
    return s ? STATUS_ORDER.indexOf(s) : STATUS_ORDER.length;
  };
  if (live) list.sort((a, b) => rank(a) - rank(b) || (live.get(a.id)?.stepStart ?? Infinity) - (live.get(b.id)?.stepStart ?? Infinity));
  else if (mode === 'moves') list.sort((a, b) => (props.itemBy.get(a.id)?.seq ?? 1e9) - (props.itemBy.get(b.id)?.seq ?? 1e9));
  const todoLabel = mode === 'asis' ? 'AS-IS 자리 없음' : mode === 'tobe' ? 'TO-BE 없음' : mode === 'live' ? '남은 이동' : '이동하는 직원';
  const todoCount = emps.filter(isTodo).length;
  return (
    <aside className={`fp-side emp-panel${d && editable ? ' drop-ready' : ''}${d?.over === 'unassign' ? ' drop-over' : ''}`} data-drop={editable ? 'unassign' : undefined}>
      <input className="input" placeholder="이름·사번·부서 검색" value={q} onChange={(e) => setQ(e.target.value)} />
      <div className="seg" style={{ marginTop: 8 }}>
        <button type="button" className={`btn sm ${tab === 'todo' ? 'on' : ''}`} onClick={() => setTab('todo')}>
          {todoLabel} {todoCount}
        </button>
        <button type="button" className={`btn sm ${tab === 'here' ? 'on' : ''}`} onClick={() => setTab('here')} title="보이는 층에 자리가 있는 직원">
          이 층
        </button>
        <button type="button" className={`btn sm ${tab === 'all' ? 'on' : ''}`} onClick={() => setTab('all')}>
          전체
        </button>
      </div>
      {d && editable && <div className="drop-hint">여기에 놓으면 {mode === 'asis' ? 'AS-IS' : 'TO-BE'} 자리를 비웁니다</div>}
      <ul className="emp-list">
        {list.slice(0, 400).map((e) => {
          const cur = seatOf(e, 'cur');
          const next = seatOf(e, 'new');
          const it = props.itemBy.get(e.id);
          const k = kinds[e.id];
          const le = live?.get(e.id);
          return (
            <li
              key={e.id}
              className={`emp-row${props.focusId === e.id ? ' on' : ''}${editable ? ' draggable' : ''}`}
              onPointerDown={(ev) => props.onDragStart(ev, e)}
              onClick={() => props.onFocus(e.id)}
            >
              <div className="row between" style={{ flexWrap: 'nowrap' }}>
                <span className="strong">{e.name}</span>
                {live ? (
                  le ? (
                    <StatusBadge status={le.status} />
                  ) : (
                    <span className="badge">계획 없음</span>
                  )
                ) : k ? (
                  <span className={`badge kind-${k}`}>{KIND_LABEL[k]}</span>
                ) : (
                  <span className="badge danger">확인</span>
                )}
              </div>
              <div className="small muted ellipsis">{e.dept || '부서 없음'}</div>
              <div className="small ellipsis">
                <span className={cur ? '' : 'faint'}>{cur ? `${cur.zone}-${cur.number}` : '자리 없음'}</span>
                <span className="faint"> → </span>
                <span className={next ? '' : 'faint'}>
                  {k === 'stay' ? '유지' : next ? `${floorLabel(next.floor)} ${next.zone}-${next.number}` : planMode && (it?.kind === 'leave' || k === 'leave') ? '비우기만' : '미정'}
                </span>
                {planMode && it && it.mode !== 'blocked' && le?.status !== 'done' && <span className="muted"> · {fmtTime(le?.stepStart ?? it.vacateStart ?? it.moveInStart, props.tz)}</span>}
                {planMode && it?.mode === 'blocked' && <span className="danger-text"> · 배정 불가</span>}
              </div>
            </li>
          );
        })}
        {list.length > 400 && <li className="small muted">… {list.length - 400}명 더 있음. 검색으로 좁히세요.</li>}
        {!list.length && (
          <li className="small muted">
            {tab === 'todo' ? (mode === 'live' ? '남은 이동이 없습니다.' : mode === 'moves' ? '이동하는 직원이 없습니다.' : '모두 자리가 정해졌습니다.') : '해당하는 직원이 없습니다.'}
          </li>
        )}
      </ul>
      {editable &&
        (adding ? (
          <AddEmployee onCancel={() => setAdding(false)} onAdd={async (x) => (await props.onAdd(x)) && setAdding(false)} />
        ) : (
          <button type="button" className="btn sm" onClick={() => setAdding(true)}>
            + 직원 추가
          </button>
        ))}
    </aside>
  );
});

function AddEmployee(props: { onAdd: (e: { name: string; empNo: string; dept: string }) => void; onCancel: () => void }) {
  const [v, setV] = useState({ name: '', empNo: '', dept: '' });
  return (
    <form
      className="col box"
      style={{ gap: 6 }}
      onSubmit={(e) => {
        e.preventDefault();
        if (v.name.trim() && v.empNo.trim()) props.onAdd(v);
      }}
    >
      <div className="small strong">직원 추가 — 추가한 뒤 좌석에 끌어 놓으세요</div>
      <input className="input sm" placeholder="이름" value={v.name} onChange={(e) => setV({ ...v, name: e.target.value })} autoFocus />
      <input className="input sm" placeholder="사번" value={v.empNo} onChange={(e) => setV({ ...v, empNo: e.target.value })} />
      <input className="input sm" placeholder="부서" value={v.dept} onChange={(e) => setV({ ...v, dept: e.target.value })} />
      <div className="row">
        <button className="btn sm primary" disabled={!v.name.trim() || !v.empNo.trim()}>
          추가
        </button>
        <button type="button" className="btn sm" onClick={props.onCancel}>
          취소
        </button>
      </div>
    </form>
  );
}

function EmpDetail(props: {
  e: Employee;
  kind: EmployeeKind | null | undefined;
  item: PlanItem | null;
  tz: string;
  chain: Employee[];
  occ: { cur: Map<string, Employee[]>; next: Map<string, Employee[]> };
  kinds: Record<number, EmployeeKind | null>;
  editable: boolean;
  busy: boolean;
  onClear: (s: Side) => void;
  onStay: () => void;
  onFocus: (id: number) => void;
  onClose: () => void;
  areas: StagingArea[];
  extra?: React.ReactNode;
}) {
  const { e, kind, item } = props;
  const cur = effectiveSeat(e, kind, 'cur');
  const next = effectiveSeat(e, kind, 'new');
  // 내 새 자리를 지금 쓰는 사람(먼저 비워야 함), 내 지금 자리로 들어올 사람
  const blocker = next && kind !== 'stay' ? props.occ.cur.get(seatKey(next))?.find((x) => x.id !== e.id) : undefined;
  const waiter = cur && kind !== 'stay' ? props.occ.next.get(seatKey(cur))?.find((x) => x.id !== e.id) : undefined;
  const area = item?.stagingAreaId ? props.areas.find((a) => a.id === item.stagingAreaId) : null;
  return (
    <div className="col">
      <div className="row between">
        <h3>{e.name}</h3>
        <button type="button" className="btn sm ghost" onClick={props.onClose} aria-label="닫기">
          ✕
        </button>
      </div>
      <div className="small muted">
        {e.dept || '부서 없음'} · {e.empNo}
      </div>
      <div>{kind ? <span className={`badge kind-${kind}`}>{KIND_LABEL[kind]}</span> : <span className="badge danger">배치표 확인 필요</span>}</div>
      {props.extra}
      <dl className="kv">
        <dt>AS-IS</dt>
        <dd className="seat">{seatLabel(cur)}</dd>
        <dt>TO-BE</dt>
        <dd className="seat">{kind === 'stay' ? `${seatLabel(cur)} (유지)` : seatLabel(next)}</dd>
        {item && (
          <>
            <dt>일정</dt>
            <dd>
              {item.mode === 'blocked' ? (
                <span className="danger-text">배정 불가 · {item.reason}</span>
              ) : item.mode === 'staged' ? (
                `적치 ${fmtTime(item.vacateStart, props.tz)} → 새 자리 ${fmtTime(item.moveInStart, props.tz)}`
              ) : (
                fmtRange(item.vacateStart ?? item.moveInStart, item.vacateEnd ?? item.moveInEnd, props.tz)
              )}
            </dd>
            {area && (
              <>
                <dt>적치</dt>
                <dd>{area.name}</dd>
              </>
            )}
          </>
        )}
      </dl>
      {(blocker || waiter) && (
        <div className="box small col" style={{ gap: 4 }}>
          {blocker && (
            <div>
              새 자리를{' '}
              <button type="button" className="linkish strong" onClick={() => props.onFocus(blocker.id)}>
                {blocker.name}
              </button>
              이(가) 먼저 비워야 합니다.
            </div>
          )}
          {waiter && (
            <div>
              이 자리가 비면{' '}
              <button type="button" className="linkish strong" onClick={() => props.onFocus(waiter.id)}>
                {waiter.name}
              </button>
              이(가) 들어옵니다.
            </div>
          )}
          {props.chain.length > 1 && <div className="muted">연결된 이동 {props.chain.length + 1}명 (화살표로 표시)</div>}
        </div>
      )}
      {props.editable && (
        <div className="col" style={{ gap: 6 }}>
          <div className="small muted">좌석에서 끌어 다른 좌석에 놓으면 옮기고, 사람이 있으면 맞바꿉니다. 왼쪽 목록에 놓으면 자리를 비웁니다.</div>
          <div className="row">
            {cur && (
              <button type="button" className="btn sm" disabled={props.busy} onClick={() => props.onClear('cur')}>
                AS-IS 비우기
              </button>
            )}
            {next && kind !== 'stay' && (
              <button type="button" className="btn sm" disabled={props.busy} onClick={() => props.onClear('new')}>
                TO-BE 비우기
              </button>
            )}
            {cur && kind !== 'stay' && (
              <button type="button" className="btn sm" disabled={props.busy} onClick={props.onStay}>
                현재 자리 유지
              </button>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

function Summary(props: {
  mode: BoardMode;
  hoverKey: string | null;
  seatPos: Map<string, { seat: Seat }>;
  occ: { cur: Map<string, Employee[]>; next: Map<string, Employee[]> };
  kinds: Record<number, EmployeeKind | null>;
  timeline: boolean;
  t: number;
  tz: string;
  ops: { it: PlanItem; ph: Phase }[];
  otherOps: number;
  staged: PlanItem[];
  empById: Map<number, Employee>;
  areas: StagingArea[];
  onFocus: (id: number) => void;
  undoLabel: string | null;
  extra?: React.ReactNode;
}) {
  const h = props.hoverKey ? props.seatPos.get(props.hoverKey) : null;
  const name = (id: number) => props.empById.get(id)?.name ?? `#${id}`;
  return (
    <div className="col">
      {h ? (
        <>
          <h3 className="seat">{seatLabel(h.seat)}</h3>
          <dl className="kv small">
            <dt>AS-IS</dt>
            <dd>{props.occ.cur.get(props.hoverKey!)?.map((e) => e.name).join(', ') || <span className="faint">비어 있음</span>}</dd>
            <dt>TO-BE</dt>
            <dd>{props.occ.next.get(props.hoverKey!)?.map((e) => e.name).join(', ') || <span className="faint">비어 있음</span>}</dd>
          </dl>
        </>
      ) : (
        <div className="small muted">
          {props.mode === 'asis' && '지금 누가 어디에 앉아 있는지 정합니다. 왼쪽 목록이나 좌석에서 직원을 끌어 좌석에 놓으세요.'}
          {props.mode === 'tobe' &&
            '이사 후 자리를 정합니다. 처음부터 정한다면 ‘TO-BE 없는 n명 현재 자리 유지’로 모두 제자리에 두고 옮길 사람만 끌어 놓으면 빠릅니다. TO-BE 자리가 없는 사람은 자리를 비우기만 하는 것으로 계획합니다.'}
          {props.mode === 'moves' && '화살표는 현재 자리 → 새 자리입니다. 좌석을 누르면 그 사람과 연결된 이동(누가 먼저 비워야 하는지)을 보여 줍니다.'}
          {props.mode === 'live' &&
            '좌석 색은 그 자리에 지금 있는 사람의 상태입니다. 비었으면 들어올 사람을 점선으로 표시합니다. 화살표는 지금 움직일 수 있거나 움직이는 이동입니다. 좌석을 누르면 비움·도착을 기록합니다.'}
        </div>
      )}
      {props.extra}
      {props.undoLabel && <div className="small muted">마지막 변경: {props.undoLabel} (⌘Z로 되돌리기)</div>}
      {props.timeline && (
        <>
          <h3 className="gap-top">
            {fmtTime(props.t, props.tz)} 이 층 이동 {props.ops.length}건{props.otherOps > 0 && <span className="muted small"> · 다른 층 {props.otherOps}건</span>}
          </h3>
          <ul className="plain-list small op-list">
            {props.ops.map(({ it, ph }) => (
              <li key={it.employeeId}>
                <button type="button" className="linkish strong" onClick={() => props.onFocus(it.employeeId)}>
                  {name(it.employeeId)}
                </button>{' '}
                <span className="seat">
                  {ph === 'out' && it.mode === 'staged' ? `${seatLabel(it.from)} → 적치` : ph === 'in' && it.mode === 'staged' ? `적치 → ${seatLabel(it.to)}` : `${seatLabel(it.from)} → ${seatLabel(it.to)}`}
                </span>
              </li>
            ))}
          </ul>
          {props.staged.length > 0 && (
            <>
              <h3 className="gap-top">임시 적치 중 {props.staged.length}명</h3>
              <ul className="plain-list small">
                {props.staged.map((it) => (
                  <li key={it.employeeId}>
                    {name(it.employeeId)} · {props.areas.find((a) => a.id === it.stagingAreaId)?.name ?? ''}
                  </li>
                ))}
              </ul>
            </>
          )}
        </>
      )}
    </div>
  );
}

function LiveBar({ live, pid, tz }: { live: LiveData | null; pid: number; tz: string }) {
  if (!live) return null;
  if (!live.plan)
    return (
      <div className="notice info row" style={{ margin: '0 12px 8px' }}>
        확정된 이동 계획이 없습니다. <Link to={`/p/${pid}/plan`}>이동 계획</Link>을 확정하면 당일 진행 상황을 도면에서 봅니다.
      </div>
    );
  const snap = live.snapshot;
  return (
    <div className={`notice ${live.plan.stale ? 'warn' : 'info'} row`} style={{ margin: '0 12px 8px' }}>
      <span>
        확정 계획 v{live.plan.version} · <span className="num strong">{fmtTime(snap.now, tz)}</span> 현재
        {snap.currentSlot ? ` · 시간대 ${fmtRange(snap.currentSlot.start, snap.currentSlot.end, tz)}` : snap.inWindow ? '' : ' · 이사 가능 시간 밖'}
      </span>
      {live.plan.stale && <span>· 확정 뒤 배치가 바뀌었습니다. 반영하려면 재조정안을 확정하세요.</span>}
      <div className="grow" />
      <Link to={`/p/${pid}/live`}>표로 보기 · 지연 재조정</Link>
    </div>
  );
}

/** 당일 현황: 도면에서 고른 직원의 진행 상태와 기록 버튼 */
function LiveBox(props: {
  le: LiveEmployee | undefined;
  it: PlanItem | undefined;
  name: (id: number | null) => string;
  tz: string;
  busy: boolean;
  onMark: (f: 'vacated' | 'movedIn') => void;
  onEdit: () => void;
  onFocus: (id: number) => void;
}) {
  const { le, it, tz } = props;
  if (!it || !le) return <div className="small muted">확정 계획에 이 직원의 이동이 없습니다.</div>;
  const blocked = it.mode === 'blocked';
  return (
    <div className="box col live-box" style={{ gap: 6 }}>
      <div className="row">
        <StatusBadge status={le.status} />
        <span className="small muted">{stepLabel(le.step, it)}</span>
      </div>
      <div className="small">{liveDetail(le, it, props.name, tz)}</div>
      {le.waitingForId !== null && (
        <div className="small">
          먼저 비워야 하는 사람:{' '}
          <button type="button" className="linkish strong" onClick={() => props.onFocus(le.waitingForId!)}>
            {props.name(le.waitingForId)}
          </button>
          {le.rootCauseId !== null && le.rootCauseId !== le.waitingForId && (
            <>
              {' '}
              · 원인{' '}
              <button type="button" className="linkish strong danger-text" onClick={() => props.onFocus(le.rootCauseId!)}>
                {props.name(le.rootCauseId)}
              </button>
            </>
          )}
        </div>
      )}
      <div className="row">
        {it.kind !== 'new' &&
          (le.vacatedAt ? (
            <span className="small ok-text">비움 {fmtTime(le.vacatedAt, tz)}</span>
          ) : (
            <button type="button" className="btn sm" disabled={props.busy || blocked} onClick={() => props.onMark('vacated')}>
              비움 기록
            </button>
          ))}
        {it.kind !== 'leave' &&
          (le.movedInAt ? (
            <span className="small ok-text">도착 {fmtTime(le.movedInAt, tz)}</span>
          ) : (
            <button type="button" className="btn sm primary" disabled={props.busy || blocked} onClick={() => props.onMark('movedIn')}>
              도착 기록
            </button>
          ))}
        <button type="button" className="btn sm ghost" onClick={props.onEdit}>
          정정
        </button>
      </div>
    </div>
  );
}

/** 당일 현황: 아무도 고르지 않았을 때 옆 패널 */
function LiveSummary(props: {
  live: LiveData | null;
  itemBy: Map<number, PlanItem>;
  visible: Map<string, unknown>;
  name: (id: number | null) => string;
  tz: string;
  pid: number;
  onFocus: (id: number) => void;
}) {
  const { live, tz } = props;
  if (!live) return <div className="small muted gap-top">진행 상황을 불러오는 중…</div>;
  if (!live.plan) return null;
  const snap = live.snapshot;
  const total = snap.employees.length;
  const c = snap.counts;
  const pct = total ? Math.round((c.done / total) * 100) : 0;
  const here = (id: number) => {
    const it = props.itemBy.get(id);
    return [it?.from, it?.to].some((s) => s && props.visible.has(seatKey(s)));
  };
  const ready = snap.employees.filter((l) => l.status === 'ready').sort((a, b) => (a.stepStart ?? 0) - (b.stepStart ?? 0));
  const readyHere = ready.filter((l) => here(l.employeeId));
  const seatOf = (id: number) => {
    const it = props.itemBy.get(id);
    return it ? `${it.from ? seatLabel(it.from) : '신규'} → ${it.to ? seatLabel(it.to) : '비우기만'}` : '';
  };
  return (
    <div className="col live-summary">
      <div className="row between gap-top">
        <h3>진행률</h3>
        <span className="num strong">{pct}%</span>
      </div>
      <div className="meter ok" title={`${c.done} / ${total}`}>
        <i style={{ width: `${pct}%` }} />
      </div>
      <div className="small muted">
        {c.done.toLocaleString()} / {total.toLocaleString()}명 완료
      </div>
      <div className="row" style={{ flexWrap: 'wrap', gap: 4 }}>
        {STATUS_ORDER.filter((k) => k !== 'done' && c[k] > 0).map((k) => (
          <span key={k} className={`badge ${k}`}>
            {STATUS_LABEL[k]} {c[k]}
          </span>
        ))}
      </div>
      <h3 className="gap-top">
        지연 <span className={`badge ${snap.delays.length ? 'danger' : 'ok'}`}>{snap.delays.length}건</span>
      </h3>
      {snap.delays.length === 0 ? (
        <div className="small muted">지연된 이동이 없습니다.</div>
      ) : (
        <ul className="plain-list small op-list">
          {snap.delays.map((dl) => (
            <li key={dl.employeeId}>
              <button type="button" className="linkish strong" onClick={() => props.onFocus(dl.employeeId)}>
                {props.name(dl.employeeId)}
              </button>{' '}
              <span className="danger-text">{dl.overdueMinutes}분</span>
              {!here(dl.employeeId) && <span className="muted"> · 다른 층</span>}
              <div className="muted">
                막힌 좌석 <span className="seat">{seatLabel(dl.causeSeat)}</span> · 기다리는 사람 {dl.affectedIds.length}명
              </div>
            </li>
          ))}
        </ul>
      )}
      <h3 className="gap-top">
        지금 이동 가능 {readyHere.length}명{ready.length > readyHere.length && <span className="muted small"> · 다른 층 {ready.length - readyHere.length}명</span>}
      </h3>
      {readyHere.length === 0 ? (
        <div className="small muted">이 층에서 지금 움직일 사람이 없습니다.</div>
      ) : (
        <ul className="plain-list small op-list">
          {readyHere.slice(0, 40).map((l) => (
            <li key={l.employeeId}>
              <button type="button" className="linkish strong" onClick={() => props.onFocus(l.employeeId)}>
                {props.name(l.employeeId)}
              </button>{' '}
              <span className="seat">{seatOf(l.employeeId)}</span>
              <span className="muted"> · {fmtTime(l.stepEnd, tz)}까지</span>
            </li>
          ))}
          {readyHere.length > 40 && <li className="muted">… {readyHere.length - 40}명 더</li>}
        </ul>
      )}
    </div>
  );
}
