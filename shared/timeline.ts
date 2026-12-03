/** 계획 항목을 시간대별 작업 목록으로 펼친다 (화면의 시간대별 이동표와 엑셀 내보내기에서 공통 사용) */
import { toSLoc } from './planning.ts';
import { buildSlots, resourceCaps, type Slot } from './slots.ts';
import { legUsesResource } from './solver.ts';
import { normKey } from './seats.ts';
import type { LiveStatus, Plan, PlanItem, ProjectSettings, Seat, SharedResource, StagingArea } from './types.ts';

export type OpType = 'move' | 'toStaging' | 'fromStaging' | 'leave' | 'arrive';

export const OP_LABEL: Record<OpType, string> = {
  move: '자리 이동',
  toStaging: '임시 적치 반입',
  fromStaging: '적치 → 새 자리',
  leave: '자리 비움',
  arrive: '신규 입주',
};

export interface PlanOp {
  start: number;
  end: number;
  employeeId: number;
  type: OpType;
  from: Seat | null;
  to: Seat | null;
  stagingAreaId: number | null;
  /** 이 작업 전에 비워져야 하는 좌석의 기존 사용자 */
  waitsForId: number | null;
  seq: number;
}

export function planOps(items: PlanItem[]): PlanOp[] {
  const ops: PlanOp[] = [];
  for (const it of items) {
    if (it.mode === 'blocked') continue;
    const base = { employeeId: it.employeeId, seq: it.seq, stagingAreaId: it.stagingAreaId };
    if (it.mode === 'direct') {
      const start = (it.vacateStart ?? it.moveInStart)!;
      const end = (it.vacateEnd ?? it.moveInEnd)!;
      const type: OpType = it.kind === 'leave' ? 'leave' : it.kind === 'new' ? 'arrive' : 'move';
      ops.push({ ...base, start, end, type, from: it.from, to: it.to, waitsForId: it.kind === 'leave' ? null : it.blockerId, stagingAreaId: null });
    } else {
      if (it.vacateStart !== null)
        ops.push({ ...base, start: it.vacateStart, end: it.vacateEnd!, type: 'toStaging', from: it.from, to: null, waitsForId: null });
      if (it.moveInStart !== null)
        ops.push({ ...base, start: it.moveInStart, end: it.moveInEnd!, type: 'fromStaging', from: null, to: it.to, waitsForId: it.blockerId });
    }
  }
  return ops.sort((a, b) => a.start - b.start || a.seq - b.seq || a.employeeId - b.employeeId);
}

export interface SlotUsage {
  slot: Slot;
  ops: number;
  resources: { id: number; used: number; cap: number }[];
  staging: { id: number; used: number; cap: number }[];
}

/** 시간대별 자원·적치 공간 사용량 */
export function slotUsage(plan: Pick<Plan, 'items'>, settings: ProjectSettings, areas: StagingArea[], resources: SharedResource[]): SlotUsage[] {
  const slots = buildSlots(settings);
  const idx = new Map(slots.map((s, i) => [s.start, i]));
  const caps = resources.map((r) => resourceCaps(r, slots, settings.timezone));
  const sRes = resources.map((r) => ({ building: r.building.trim() ? normKey(r.building) : null, appliesTo: r.appliesTo }));
  const areaById = new Map(areas.map((a) => [a.id, a]));
  const out: SlotUsage[] = slots.map((slot, i) => ({
    slot,
    ops: 0,
    resources: resources.map((r, ri) => ({ id: r.id, used: 0, cap: caps[ri][i] })),
    staging: areas.map((a) => ({ id: a.id, used: 0, cap: a.capacity })),
  }));
  for (const op of planOps(plan.items)) {
    const i = idx.get(op.start);
    if (i === undefined) continue;
    out[i].ops++;
    const area = op.stagingAreaId !== null ? areaById.get(op.stagingAreaId) : undefined;
    const from = op.type === 'arrive' ? null : op.type === 'fromStaging' ? (area ? toSLoc(area) : null) : toSLoc(op.from);
    const to = op.type === 'leave' ? null : op.type === 'toStaging' ? (area ? toSLoc(area) : null) : toSLoc(op.to);
    sRes.forEach((r, ri) => {
      if (legUsesResource(r, from, to)) out[i].resources[ri].used++;
    });
  }
  for (const it of plan.items) {
    if (it.mode !== 'staged' || it.stagingAreaId === null) continue;
    const ai = areas.findIndex((a) => a.id === it.stagingAreaId);
    if (ai < 0) continue;
    const s1 = it.vacateStart !== null ? idx.get(it.vacateStart) ?? 0 : 0;
    const s2 = it.moveInStart !== null ? idx.get(it.moveInStart) ?? slots.length - 1 : slots.length - 1;
    for (let t = s1; t <= s2 && t < out.length; t++) out[t].staging[ai].used++;
  }
  return out;
}

export const STATUS_LABEL: Record<LiveStatus, string> = {
  done: '완료',
  in_progress: '이동 중',
  staged: '임시 적치 중',
  ready: '이동 가능',
  waiting: '대기',
  delayed: '지연',
  scheduled: '예정',
  unplanned: '일정 미정',
};

export const MODE_LABEL = { direct: '직접 이동', staged: '임시 적치 경유', blocked: '배정 불가' } as const;
