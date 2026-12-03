/**
 * 이사 당일 상태 계산. 확정 계획 + 실제 진행 기록 + 현재 시각으로 직원별 상태를 정한다.
 *
 * - 새 좌석의 기존 사용자가 자리 비움을 확인받기 전에는 그 좌석으로의 이동은 '대기'.
 *   (기존 사용자의 새 자리 이동 완료는 기다리지 않는다)
 * - 좌석이 비었고, 배정 시각이 되었고, 현재 엘리베이터·적치 공간에 여유가 있으면 '이동 가능'.
 * - 스스로 할 수 있었는데 배정 시간대가 끝나고 유예 시간까지 지나면 '지연'. 지연 직원 때문에 막힌 사람은 '대기'로 두고
 *   근본 원인(rootCauseId)으로 지연 직원을 가리킨다.
 */
import { buildSlots, slotCapacity } from './slots.ts';
import { legUsesResource } from './solver.ts';
import { floorKey, normKey, seatKey } from './seats.ts';
import { MINUTE, windowsToIntervals } from './time.ts';
import type {
  DelayInfo,
  LiveEmployee,
  LiveSnapshot,
  LiveStatus,
  Plan,
  PlanItem,
  Progress,
  ProjectSettings,
  Seat,
  SharedResource,
  StagingArea,
} from './types.ts';

export interface LiveInput {
  now: number;
  settings: ProjectSettings;
  plan: Plan | null;
  progress: Map<number, Progress>;
  areas: StagingArea[];
  resources: SharedResource[];
}

export const EMPTY_COUNTS = (): Record<LiveStatus, number> => ({
  done: 0,
  in_progress: 0,
  staged: 0,
  ready: 0,
  waiting: 0,
  delayed: 0,
  scheduled: 0,
  unplanned: 0,
});

export interface ProgressState {
  vacated: boolean;
  vacatedAt: number | null;
  movedIn: boolean;
  movedInAt: number | null;
  done: boolean;
}

export function progressState(item: Pick<PlanItem, 'kind'>, p: Progress | undefined): ProgressState {
  // 새 자리 이동 완료를 표시했다면 기존 자리는 이미 비운 것으로 본다
  const vacatedAt = item.kind === 'new' ? null : (p?.vacatedAt ?? p?.movedInAt ?? null);
  const vacated = item.kind === 'new' ? true : vacatedAt !== null;
  const movedInAt = item.kind === 'leave' ? null : (p?.movedInAt ?? null);
  const movedIn = item.kind === 'leave' ? vacated : movedInAt !== null;
  return { vacated, vacatedAt, movedIn, movedInAt, done: item.kind === 'leave' ? vacated : movedIn };
}

/** 계획과 진행 기록으로 만든 좌석 의존 그래프 */
export interface LiveGraph {
  items: Map<number, PlanItem>;
  state: Map<number, ProgressState>;
  /** 이 직원의 새 좌석을 아직 비우지 않은 기존 사용자 */
  pendingBlocker(id: number): PlanItem | undefined;
  /** 이 직원의 새 좌석의 원래 사용자(이미 비웠어도) */
  originalBlocker(id: number): PlanItem | undefined;
  /** 이 직원의 기존 좌석으로 들어올 직원 */
  dependent(id: number): PlanItem | undefined;
}

export function buildLiveGraph(plan: Plan, progress: Map<number, Progress>): LiveGraph {
  const items = new Map(plan.items.map((i) => [i.employeeId, i]));
  const state = new Map(plan.items.map((i) => [i.employeeId, progressState(i, progress.get(i.employeeId))]));
  const byOld = new Map<string, PlanItem>();
  const byNew = new Map<string, PlanItem>();
  for (const it of plan.items) {
    if (it.from && it.kind !== 'new') byOld.set(seatKey(it.from), it);
    if (it.to && it.kind !== 'leave') byNew.set(seatKey(it.to), it);
  }
  const originalBlocker = (id: number) => {
    const it = items.get(id);
    if (!it?.to || it.kind === 'leave') return undefined;
    const b = byOld.get(seatKey(it.to));
    return b && b.employeeId !== id ? b : undefined;
  };
  return {
    items,
    state,
    originalBlocker,
    pendingBlocker(id) {
      const b = originalBlocker(id);
      return b && !state.get(b.employeeId)!.vacated ? b : undefined;
    },
    dependent(id) {
      const it = items.get(id);
      if (!it?.from || it.kind === 'new') return undefined;
      const d = byNew.get(seatKey(it.from));
      return d && d.employeeId !== id ? d : undefined;
    },
  };
}

/**
 * 직원 id의 기존 좌석 비움이 늦어지면 영향을 받는 직원들.
 * 그 좌석으로 들어올 직원, 그리고 그 직원이 직접 이동이라 자기 자리도 늦게 비우게 되면 그 자리로 들어올 직원… 으로 이어진다.
 */
export function affectedBy(g: LiveGraph, id: number): number[] {
  const out: number[] = [];
  const seen = new Set<number>([id]);
  const st = g.state.get(id);
  if (!st || st.vacated) return out;
  let cur = id;
  for (;;) {
    const dep = g.dependent(cur);
    if (!dep || seen.has(dep.employeeId)) break;
    const ds = g.state.get(dep.employeeId)!;
    if (ds.done) break;
    seen.add(dep.employeeId);
    out.push(dep.employeeId);
    // 임시 적치 직원은 자기 자리를 먼저 비우므로 연쇄가 끊긴다
    if (dep.mode !== 'direct' || ds.vacated) break;
    cur = dep.employeeId;
  }
  return out;
}

function sloc(s: Seat | null | { building: string; floor: string }) {
  return s ? { building: normKey(s.building), floor: floorKey(s.floor) } : null;
}

export function computeLive(input: LiveInput): LiveSnapshot {
  const { now, settings, plan, progress, areas, resources } = input;
  const tz = settings.timezone;
  const windows = windowsToIntervals(settings.windows, tz);
  const inWindow = windows.some((w) => w.start <= now && now < w.end);
  const slots = buildSlots(settings);
  const cur = slots.find((s) => s.start <= now && now < s.end) ?? null;
  const counts = EMPTY_COUNTS();
  const resCap = resources.map((r) => (cur ? slotCapacity(r, cur, tz) : 0));
  const resourceUse = resources.map((r, i) => ({ id: r.id, name: r.name, inUse: 0, capacity: resCap[i] }));
  const stagingUse = areas.map((a) => ({ id: a.id, name: a.name, inUse: 0, capacity: a.capacity }));
  if (!plan) {
    return { now, planId: null, planVersion: null, counts, employees: [], delays: [], inWindow, currentSlot: cur, resourceUse, stagingUse };
  }
  const slotMs = plan.slotMinutes * MINUTE;
  const graceMs = settings.graceMinutes * MINUTE;
  const g = buildLiveGraph(plan, progress);
  const areaIdx = new Map(areas.map((a, i) => [a.id, i]));
  const sRes = resources.map((r) => ({ building: r.building.trim() ? normKey(r.building) : null, appliesTo: r.appliesTo }));
  const legRes = (from: ReturnType<typeof sloc>, to: ReturnType<typeof sloc>) =>
    sRes.map((r, i) => (legUsesResource(r, from, to) ? i : -1)).filter((i) => i >= 0);
  const areaLoc = (id: number | null) => {
    const a = id !== null ? areas[areaIdx.get(id) ?? -1] : undefined;
    return a ? { building: normKey(a.building), floor: floorKey(a.floor) } : null;
  };

  // 현재 사용 중인 자원: 직접 이동으로 자리를 비우고 아직 새 자리에 도착하지 않은 직원(최대 한 시간대 동안)
  for (const it of plan.items) {
    const st = g.state.get(it.employeeId)!;
    if (it.kind === 'move' && it.mode === 'direct' && st.vacated && !st.movedIn && st.vacatedAt !== null && now - st.vacatedAt < slotMs) {
      for (const ri of legRes(sloc(it.from), sloc(it.to))) resourceUse[ri].inUse++;
    }
    if (it.mode === 'staged' && st.vacated && !st.movedIn && it.stagingAreaId !== null) {
      const ai = areaIdx.get(it.stagingAreaId);
      if (ai !== undefined) stagingUse[ai].inUse++;
    }
  }

  interface Work {
    it: PlanItem;
    le: LiveEmployee;
    prereqSince: number;
  }
  const list: Work[] = [];
  const candidates: Work[] = [];
  for (const it of plan.items) {
    const st = g.state.get(it.employeeId)!;
    const le: LiveEmployee = {
      employeeId: it.employeeId,
      status: 'scheduled',
      step: null,
      stepStart: null,
      stepEnd: null,
      waitReason: null,
      waitingSeat: null,
      waitingForId: null,
      rootCauseId: null,
      capacityName: null,
      overdueMinutes: 0,
      vacatedAt: st.vacatedAt,
      movedInAt: st.movedInAt,
    };
    const w: Work = { it, le, prereqSince: 0 };
    list.push(w);
    if (st.done) {
      le.status = 'done';
      continue;
    }
    if (it.mode === 'blocked') {
      le.status = 'unplanned';
      continue;
    }
    if (it.kind === 'move' && it.mode === 'direct' && st.vacated) {
      le.status = 'in_progress';
      le.step = 'moveIn';
      le.stepStart = it.moveInStart;
      le.stepEnd = it.moveInEnd;
      continue;
    }
    if (!st.vacated) {
      le.step = it.kind === 'leave' ? 'vacate' : it.kind === 'new' ? 'moveIn' : it.mode === 'staged' ? 'vacate' : 'move';
      le.stepStart = it.kind === 'new' ? it.moveInStart : it.vacateStart;
      le.stepEnd = it.kind === 'new' ? it.moveInEnd : it.vacateEnd;
    } else {
      le.step = 'moveIn';
      le.stepStart = it.moveInStart;
      le.stepEnd = it.moveInEnd;
      w.prereqSince = st.vacatedAt ?? 0;
    }
    const needsSeat = le.step === 'move' || le.step === 'moveIn';
    if (needsSeat) {
      const orig = g.originalBlocker(it.employeeId);
      if (orig) {
        const os = g.state.get(orig.employeeId)!;
        if (!os.vacated) {
          le.waitingForId = orig.employeeId;
          le.waitingSeat = it.to;
        } else w.prereqSince = Math.max(w.prereqSince, os.vacatedAt ?? 0);
      }
    }
    const start = le.stepStart ?? Infinity;
    const end = le.stepEnd ?? start;
    if (now < start) {
      le.status = it.mode === 'staged' && st.vacated ? 'staged' : 'scheduled';
      continue;
    }
    le.overdueMinutes = Math.max(0, Math.floor((now - end) / MINUTE));
    if (le.waitingForId !== null) {
      le.status = 'waiting';
      le.waitReason = 'seat';
      continue;
    }
    const deadline = Math.max(end, w.prereqSince + slotMs) + graceMs;
    if (now >= deadline) {
      le.status = 'delayed';
      le.overdueMinutes = Math.max(0, Math.floor((now - Math.max(end, w.prereqSince + slotMs)) / MINUTE));
      continue;
    }
    candidates.push(w);
  }

  // 현장 수용 조건: 배정 시각이 이른 순서로 남은 한도를 나눠 준다
  const granted = new Int32Array(resources.length);
  const grantedStaging = new Int32Array(areas.length);
  candidates.sort((a, b) => (a.le.stepStart ?? 0) - (b.le.stepStart ?? 0) || a.it.seq - b.it.seq);
  for (const w of candidates) {
    const { it, le } = w;
    if (!inWindow) {
      le.status = 'waiting';
      le.waitReason = 'window';
      continue;
    }
    let from = sloc(it.from);
    let to = sloc(it.to);
    if (it.kind === 'new') from = null;
    if (it.kind === 'leave') to = null;
    if (it.mode === 'staged') {
      if (le.step === 'vacate') to = areaLoc(it.stagingAreaId);
      else from = areaLoc(it.stagingAreaId);
    }
    if (it.mode === 'staged' && le.step === 'vacate' && it.stagingAreaId !== null) {
      const ai = areaIdx.get(it.stagingAreaId);
      if (ai !== undefined && stagingUse[ai].inUse + grantedStaging[ai] + 1 > areas[ai].capacity) {
        le.status = 'waiting';
        le.waitReason = 'staging';
        le.capacityName = areas[ai].name;
        continue;
      }
    }
    const legs = legRes(from, to);
    const full = legs.find((ri) => resourceUse[ri].inUse + granted[ri] + 1 > resCap[ri]);
    if (full !== undefined) {
      le.status = 'waiting';
      le.waitReason = 'capacity';
      le.capacityName = resources[full].name;
      continue;
    }
    for (const ri of legs) granted[ri]++;
    if (it.mode === 'staged' && le.step === 'vacate' && it.stagingAreaId !== null) {
      const ai = areaIdx.get(it.stagingAreaId);
      if (ai !== undefined) grantedStaging[ai]++;
    }
    le.status = 'ready';
  }

  // 연쇄 대기의 근본 원인
  const byId = new Map(list.map((w) => [w.it.employeeId, w.le]));
  for (const w of list) {
    const le = w.le;
    if (le.status !== 'waiting' || le.waitReason !== 'seat') continue;
    let r = le.waitingForId;
    const seen = new Set<number>([le.employeeId]);
    while (r !== null && !seen.has(r)) {
      seen.add(r);
      const rl = byId.get(r);
      if (!rl || rl.status !== 'waiting' || rl.waitReason !== 'seat' || rl.waitingForId === null) break;
      r = rl.waitingForId;
    }
    le.rootCauseId = r;
  }

  const delays: DelayInfo[] = [];
  for (const w of list) {
    const le = w.le;
    counts[le.status]++;
    if (le.status !== 'delayed' || !le.step) continue;
    const freesSeat = le.step === 'move' || le.step === 'vacate';
    delays.push({
      employeeId: le.employeeId,
      step: le.step,
      causeSeat: freesSeat ? w.it.from : w.it.to,
      scheduledEnd: le.stepEnd ?? 0,
      overdueMinutes: le.overdueMinutes,
      affectedIds: freesSeat ? affectedBy(g, le.employeeId) : [],
    });
  }
  delays.sort((a, b) => b.affectedIds.length - a.affectedIds.length || b.overdueMinutes - a.overdueMinutes);
  for (let i = 0; i < resourceUse.length; i++) resourceUse[i].inUse += granted[i];

  return {
    now,
    planId: plan.id,
    planVersion: plan.version,
    counts,
    employees: list.map((w) => w.le),
    delays,
    inWindow,
    currentSlot: cur,
    resourceUse,
    stagingUse,
  };
}
