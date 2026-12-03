/**
 * 배치표·조건 → 계산기 입력 → 계획 항목. 처음 계획, 고정 일정 유지 재계산, 당일 지연 재조정을 모두 여기서 만든다.
 */
import { affectedBy, buildLiveGraph, progressState } from './live.ts';
import { floorKey, locLabel, normKey, seatKey } from './seats.ts';
import { allowedSlots, buildSlots, resourceCaps, type Slot } from './slots.ts';
import { legUsesResource, solve, type SArea, type SEmp, type SFixed, type SLoc, type SRes } from './solver.ts';
import { fmtDateTime, fmtTime, MINUTE } from './time.ts';
import type {
  CycleInfo,
  DelayInput,
  Employee,
  Issue,
  Plan,
  PlanItem,
  PlanMetrics,
  Progress,
  Project,
  Seat,
  SharedResource,
  StagingArea,
} from './types.ts';
import { validateEmployees, type PreparedEmployee } from './validate.ts';

export { buildSlots } from './slots.ts';

export interface PlanningData {
  project: Project;
  employees: Employee[];
  areas: StagingArea[];
  resources: SharedResource[];
  emptySeats: Seat[];
}

export interface LiveReplan {
  now: number;
  basePlan: Plan;
  progress: Map<number, Progress>;
  delays: DelayInput[];
  /** 지연 영향과 관계없이 아직 시작하지 않은 모든 이동을 현재 시각 이후로 다시 계산 */
  freeAll?: boolean;
}

export interface GenerateOptions {
  /** 고정(pinned)할 항목. 처음 계획/재계산에서 사용 */
  pins?: PlanItem[];
  /** 당일 지연 재조정 */
  live?: LiveReplan;
  seed?: number;
  maxIterations?: number;
  timeBudgetMs?: number;
}

export interface GeneratedPlan {
  items: PlanItem[];
  metrics: PlanMetrics;
  cycles: CycleInfo[];
  /** 지연 재조정에서 다시 계산한 직원 */
  affectedIds: number[];
}

export class PlanningError extends Error {
  issues: Issue[];
  constructor(message: string, issues: Issue[]) {
    super(message);
    this.issues = issues;
  }
}

export function toSLoc(s: { building: string; floor: string } | null): SLoc | null {
  return s ? { building: normKey(s.building), floor: floorKey(s.floor) } : null;
}

export function slotLabeler(slots: Slot[], tz: string): (i: number) => string {
  const multiDay = slots.length > 0 && fmtDateTime(slots[0].start, tz).slice(0, 5) !== fmtDateTime(slots[slots.length - 1].start, tz).slice(0, 5);
  return (i) => (slots[i] ? (multiDay ? fmtDateTime(slots[i].start, tz) : fmtTime(slots[i].start, tz)) : `${i + 1}번째 시간대`);
}

export function generatePlan(data: PlanningData, opts: GenerateOptions = {}): GeneratedPlan {
  const { project, areas, resources } = data;
  const settings = project.settings;
  const tz = settings.timezone;
  const v = validateEmployees(data.employees, { timezone: tz, windows: settings.windows, emptySeats: data.emptySeats });
  if (v.errorCount) throw new PlanningError(`배치표에 고쳐야 할 문제가 ${v.errorCount}건 있습니다.`, v.issues);

  const slots = buildSlots(settings);
  const slotIndex = new Map(slots.map((s, i) => [s.start, i]));
  const areaIdx = new Map(areas.map((a, i) => [a.id, i]));
  const participants = v.prepared.filter((p) => p.kind && p.kind !== 'stay');

  const sAreas: SArea[] = areas.map((a) => ({ id: a.id, name: locLabel(a), loc: toSLoc(a)!, capacity: Math.max(0, Math.floor(a.capacity)) }));
  const sRes: SRes[] = resources.map((r) => ({
    id: r.id,
    name: r.name,
    building: r.building.trim() ? normKey(r.building) : null,
    appliesTo: r.appliesTo,
    cap: resourceCaps(r, slots, tz),
  }));

  const toFixed = (it: PlanItem | undefined): SFixed | null => {
    if (!it || it.mode === 'blocked') return null;
    const vs = it.vacateStart !== null ? slotIndex.get(it.vacateStart) : null;
    const ms = it.moveInStart !== null ? slotIndex.get(it.moveInStart) : null;
    if (vs === undefined || ms === undefined) return null; // 시간대 설정이 바뀌어 맞지 않으면 고정하지 않는다
    const area = it.stagingAreaId !== null ? areaIdx.get(it.stagingAreaId) ?? null : null;
    if (it.mode === 'staged' && area === null) return null;
    return { mode: it.mode, vacateSlot: vs, moveInSlot: ms, area };
  };
  const firstSlotAtOrAfter = (t: number) => {
    const i = slots.findIndex((s) => s.start >= t);
    return i < 0 ? slots.length : i;
  };

  const baseEmp = (p: PreparedEmployee): SEmp => {
    const kind = p.kind as 'move' | 'new' | 'leave';
    return {
      id: p.emp.id,
      name: p.emp.name,
      kind,
      from: kind === 'new' ? null : toSLoc(p.cur),
      to: kind === 'leave' ? null : toSLoc(p.next),
      oldKey: kind === 'new' ? null : p.curKey,
      newKey: kind === 'leave' ? null : p.newKey,
      allowed: allowedSlots(slots, p.unavailable, p.mandatory),
      release: 0,
      stagingPref: p.emp.stagingPref,
      inStaging: null,
      fixed: null,
    };
  };

  const sEmps: SEmp[] = [];
  const kept: PlanItem[] = [];
  const pinnedIds = new Set<number>();
  let affected: number[] = [];

  if (opts.live) {
    const { now, basePlan, progress, delays, freeAll } = opts.live;
    const g = buildLiveGraph(basePlan, progress);
    const baseItems = new Map(basePlan.items.map((i) => [i.employeeId, i]));
    const pins = new Map((opts.pins ?? []).filter((p) => p.pinned).map((p) => [p.employeeId, p]));
    const delayMin = new Map(delays.map((d) => [d.employeeId, Math.max(0, d.minutes)]));
    const affectedSet = new Set<number>();
    for (const d of delays) {
      affectedSet.add(d.employeeId);
      for (const a of affectedBy(g, d.employeeId)) affectedSet.add(a);
    }
    const nowSlot = firstSlotAtOrAfter(now);
    for (const p of participants) {
      const id = p.emp.id;
      const base = baseItems.get(id);
      const pin = pins.get(id);
      const st = progressState({ kind: p.kind as 'move' | 'new' | 'leave' }, progress.get(id));
      if (base && st.done) {
        kept.push(base);
        continue;
      }
      const se = baseEmp(p);
      const free = !!freeAll || affectedSet.has(id) || !base || base.mode === 'blocked';
      const release = delayMin.has(id) ? firstSlotAtOrAfter(now + delayMin.get(id)! * MINUTE) : nowSlot;
      if (free && !pin) affectedSet.add(id);
      if (p.kind === 'move' && st.vacated) {
        if (base && base.mode === 'direct') {
          kept.push(base); // 이동 중: 그대로 둔다
          affectedSet.delete(id);
          continue;
        }
        // 적치 공간에 짐이 있음: 반입만 남음
        const area = base?.stagingAreaId != null ? areaIdx.get(base.stagingAreaId) : undefined;
        if (area === undefined) {
          kept.push(base!);
          affectedSet.delete(id);
          continue;
        }
        se.inStaging = area;
        const src = pin ?? (free ? undefined : base);
        const ms = src?.moveInStart != null ? slotIndex.get(src.moveInStart) : undefined;
        if (ms !== undefined) {
          se.fixed = { mode: 'staged', vacateSlot: null, moveInSlot: ms, area };
          if (pin) pinnedIds.add(id);
        } else se.release = release;
      } else if (pin) {
        se.fixed = toFixed(pin);
        if (se.fixed) pinnedIds.add(id);
        else se.release = release;
      } else if (!free) {
        se.fixed = toFixed(base);
        if (!se.fixed) se.release = release;
        if (base?.pinned) pinnedIds.add(id);
      } else {
        se.release = release;
      }
      sEmps.push(se);
    }
    affected = [...affectedSet];
  } else {
    const pins = new Map((opts.pins ?? []).filter((p) => p.pinned).map((p) => [p.employeeId, p]));
    for (const p of participants) {
      const se = baseEmp(p);
      const pin = pins.get(p.emp.id);
      if (pin) {
        se.fixed = toFixed(pin);
        if (se.fixed) pinnedIds.add(p.emp.id);
      }
      sEmps.push(se);
    }
  }

  const res = solve({
    slots,
    emps: sEmps,
    areas: sAreas,
    resources: sRes,
    seed: opts.seed ?? 1,
    maxIterations: opts.maxIterations,
    timeBudgetMs: opts.timeBudgetMs,
    slotLabel: slotLabeler(slots, tz),
  });

  const prepById = new Map(v.prepared.map((p) => [p.emp.id, p]));
  const items: PlanItem[] = [...kept.map((k) => ({ ...k }))];
  for (const it of res.items) {
    const p = prepById.get(it.id)!;
    const kind = p.kind as 'move' | 'new' | 'leave';
    const se = sEmps.find((e) => e.id === it.id)!;
    const base = opts.live?.basePlan.items.find((b) => b.employeeId === it.id);
    const keepVacate = se.inStaging !== null && base;
    items.push({
      employeeId: it.id,
      kind,
      mode: it.mode,
      vacateStart: keepVacate ? base.vacateStart : it.vacateSlot !== null ? slots[it.vacateSlot].start : null,
      vacateEnd: keepVacate ? base.vacateEnd : it.vacateSlot !== null ? slots[it.vacateSlot].end : null,
      moveInStart: it.moveInSlot !== null ? slots[it.moveInSlot].start : null,
      moveInEnd: it.moveInSlot !== null ? slots[it.moveInSlot].end : null,
      stagingAreaId: it.area !== null ? areas[it.area].id : null,
      pinned: pinnedIds.has(it.id) && it.mode !== 'blocked',
      blockerId: it.blockerId,
      reasonCode: it.reasonCode,
      reason: it.reason,
      rootId: it.rootId,
      seq: 0,
      from: kind === 'new' ? null : p.cur,
      to: kind === 'leave' ? null : p.next,
    });
  }
  // 이전 계획에서 그대로 둔 항목의 선행 직원 정보도 최신으로
  const byOld = new Map(items.filter((i) => i.from).map((i) => [seatKey(i.from!), i.employeeId]));
  for (const it of items) {
    if (!it.to) continue;
    const b = byOld.get(seatKey(it.to));
    it.blockerId = b !== undefined && b !== it.employeeId ? b : null;
  }
  assignSeq(items);

  const cycles: CycleInfo[] = res.cycles.map((c) => ({
    memberIds: c.memberIds,
    stagedId: c.stagedId,
    stagingAreaId: c.area !== null ? areas[c.area].id : null,
    blocked: c.blocked,
    reason: c.reason,
  }));
  return { items, metrics: planMetrics(items, settings.slotMinutes, cycles.length), cycles, affectedIds: affected };
}

export function itemFirstTime(it: PlanItem): number {
  return Math.min(it.vacateStart ?? Infinity, it.moveInStart ?? Infinity);
}

export function assignSeq(items: PlanItem[]): void {
  const order = items
    .filter((i) => i.mode !== 'blocked')
    .sort(
      (a, b) =>
        itemFirstTime(a) - itemFirstTime(b) ||
        (a.moveInStart ?? Infinity) - (b.moveInStart ?? Infinity) ||
        a.employeeId - b.employeeId,
    );
  order.forEach((it, i) => (it.seq = i + 1));
  for (const it of items) if (it.mode === 'blocked') it.seq = 0;
}

export function planMetrics(items: PlanItem[], slotMinutes: number, cycles: number): PlanMetrics {
  let startAt: number | null = null;
  let endAt: number | null = null;
  let maxWait = 0;
  for (const it of items) {
    if (it.mode === 'blocked') continue;
    for (const t of [it.vacateStart, it.moveInStart]) if (t !== null) startAt = startAt === null ? t : Math.min(startAt, t);
    for (const t of [it.vacateEnd, it.moveInEnd]) if (t !== null) endAt = endAt === null ? t : Math.max(endAt, t);
    if (it.mode === 'staged' && it.vacateStart !== null && it.moveInStart !== null)
      maxWait = Math.max(maxWait, (it.moveInStart - it.vacateStart) / MINUTE);
  }
  return {
    participants: items.length,
    scheduled: items.filter((i) => i.mode !== 'blocked').length,
    blocked: items.filter((i) => i.mode === 'blocked').length,
    staged: items.filter((i) => i.mode === 'staged').length,
    startAt,
    endAt,
    maxWaitMinutes: Math.round(maxWait),
    slotMinutes,
    cycles,
  };
}

export interface ItemChange {
  employeeId: number;
  before: PlanItem | null;
  after: PlanItem | null;
  fields: ('mode' | 'vacate' | 'moveIn' | 'staging' | 'added' | 'removed')[];
}

export function diffPlans(base: Plan | null, next: Pick<Plan, 'items'>): ItemChange[] {
  const before = new Map((base?.items ?? []).map((i) => [i.employeeId, i]));
  const out: ItemChange[] = [];
  const seen = new Set<number>();
  for (const a of next.items) {
    seen.add(a.employeeId);
    const b = before.get(a.employeeId) ?? null;
    if (!b) {
      if (base) out.push({ employeeId: a.employeeId, before: null, after: a, fields: ['added'] });
      continue;
    }
    const fields: ItemChange['fields'] = [];
    if (a.mode !== b.mode) fields.push('mode');
    if (a.vacateStart !== b.vacateStart) fields.push('vacate');
    if (a.moveInStart !== b.moveInStart) fields.push('moveIn');
    if (a.stagingAreaId !== b.stagingAreaId) fields.push('staging');
    if (fields.length) out.push({ employeeId: a.employeeId, before: b, after: a, fields });
  }
  for (const [id, b] of before) if (!seen.has(id)) out.push({ employeeId: id, before: b, after: null, fields: ['removed'] });
  return out;
}

export interface Violation {
  employeeId: number | null;
  code: 'SLOT' | 'TIME' | 'ORDER' | 'STAGING' | 'CAPACITY' | 'STAGING_FULL' | 'MODE';
  message: string;
}

/**
 * 계획이 좌석 점유·지정 시간·수용 한도를 지키는지 독립적으로 검사한다.
 * progress를 주면 이미 비운 좌석의 순서 조건과 끝난 작업은 건너뛴다.
 */
export function checkPlan(items: PlanItem[], data: PlanningData, progress?: Map<number, Progress>): Violation[] {
  const { project, areas, resources } = data;
  const settings = project.settings;
  const tz = settings.timezone;
  const out: Violation[] = [];
  const v = validateEmployees(data.employees, { timezone: tz, windows: settings.windows, emptySeats: data.emptySeats });
  const prep = new Map(v.prepared.map((p) => [p.emp.id, p]));
  const slots = buildSlots(settings);
  const slotIndex = new Map(slots.map((s, i) => [s.start, i]));
  const areaById = new Map(areas.map((a) => [a.id, a]));
  const byOld = new Map<string, PlanItem>();
  for (const it of items) if (it.from && it.kind !== 'new') byOld.set(seatKey(it.from), it);
  const caps = resources.map((r) => resourceCaps(r, slots, tz));
  const sRes = resources.map((r) => ({ building: r.building.trim() ? normKey(r.building) : null, appliesTo: r.appliesTo }));
  const used = resources.map(() => new Int32Array(slots.length));
  const occ = new Map<number, Int32Array>(areas.map((a) => [a.id, new Int32Array(slots.length)]));
  const st = (it: PlanItem) => progressState(it, progress?.get(it.employeeId));

  const useLeg = (slot: number, from: SLoc | null, to: SLoc | null) => {
    sRes.forEach((r, ri) => {
      if (legUsesResource(r, from, to)) used[ri][slot]++;
    });
  };

  for (const it of items) {
    if (it.mode === 'blocked') {
      continue;
    }
    const p = prep.get(it.employeeId);
    const s = st(it);
    const vi = it.vacateStart !== null ? slotIndex.get(it.vacateStart) : null;
    const mi = it.moveInStart !== null ? slotIndex.get(it.moveInStart) : null;
    if (vi === undefined || mi === undefined) {
      out.push({ employeeId: it.employeeId, code: 'SLOT', message: '시간대 경계와 맞지 않는 일정입니다.' });
      continue;
    }
    if ((it.kind !== 'new' && vi === null && !(it.mode === 'staged' && s.vacated)) || (it.kind !== 'leave' && mi === null)) {
      out.push({ employeeId: it.employeeId, code: 'SLOT', message: '필요한 시각이 비어 있습니다.' });
      continue;
    }
    if (p) {
      const allowed = allowedSlots(slots, p.unavailable, p.mandatory);
      for (const [idx, done] of [
        [vi, s.vacated],
        [mi, s.done],
      ] as const) {
        if (idx !== null && !done && !allowed[idx])
          out.push({ employeeId: it.employeeId, code: 'TIME', message: '이동 불가 시간 또는 지정 이동 시간 밖에 배정되었습니다.' });
      }
    }
    const from = toSLoc(it.from);
    const to = toSLoc(it.to);
    if (it.mode === 'direct') {
      if (it.kind === 'move' && vi !== mi)
        out.push({ employeeId: it.employeeId, code: 'MODE', message: '직접 이동인데 비움과 반입 시각이 다릅니다.' });
      const slot = (vi ?? mi)!;
      if (!s.vacated || (it.kind !== 'leave' && !s.movedIn)) useLeg(slot, it.kind === 'new' ? null : from, it.kind === 'leave' ? null : to);
    } else {
      const area = it.stagingAreaId !== null ? areaById.get(it.stagingAreaId) : undefined;
      if (!area) {
        out.push({ employeeId: it.employeeId, code: 'STAGING', message: '임시 적치 공간이 지정되지 않았습니다.' });
        continue;
      }
      if (vi !== null && mi !== null && vi >= mi)
        out.push({ employeeId: it.employeeId, code: 'STAGING', message: '임시 적치 반입이 새 좌석 반입보다 늦거나 같습니다.' });
      const aloc = toSLoc(area);
      if (vi !== null && !s.vacated) useLeg(vi, from, aloc);
      if (mi !== null && !s.movedIn) useLeg(mi, aloc, to);
      const startIdx = vi ?? 0;
      const arr = occ.get(area.id)!;
      if (mi !== null && !s.movedIn) for (let t = s.vacated ? Math.max(0, startIdx) : startIdx; t <= mi; t++) arr[t]++;
    }
    // 새 좌석의 기존 사용자가 먼저 비워야 한다
    if (it.to && it.kind !== 'leave' && !s.movedIn) {
      const b = byOld.get(seatKey(it.to));
      if (b && b.employeeId !== it.employeeId && !st(b).vacated) {
        const bv = b.mode === 'blocked' ? null : b.vacateEnd;
        if (bv === null || mi === null || bv > slots[mi].start)
          out.push({
            employeeId: it.employeeId,
            code: 'ORDER',
            message: `새 좌석의 기존 사용자(직원 ${b.employeeId})가 자리를 비우기 전에 반입하도록 배정되었습니다.`,
          });
      }
    }
  }
  resources.forEach((r, ri) => {
    for (let t = 0; t < slots.length; t++)
      if (used[ri][t] > caps[ri][t])
        out.push({ employeeId: null, code: 'CAPACITY', message: `${r.name}: ${fmtTime(slots[t].start, tz)} 시간대 ${used[ri][t]}건 > 한도 ${caps[ri][t]}` });
  });
  for (const a of areas) {
    const arr = occ.get(a.id)!;
    for (let t = 0; t < slots.length; t++)
      if (arr[t] > a.capacity)
        out.push({ employeeId: null, code: 'STAGING_FULL', message: `${a.name}: ${fmtTime(slots[t].start, tz)} 시간대 ${arr[t]}명 > 수용 ${a.capacity}` });
  }
  return out;
}
