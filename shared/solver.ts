/**
 * 자리 이동 일정 계산기.
 *
 * 모델
 * - 시간은 이사 가능 시간을 시간대(slot)로 나눈 이산 시간이다. 한 번의 짐 옮기기(작업)는 한 시간대를 쓴다.
 * - 직접 이동(D): 기존 좌석 → 새 좌석. 기존 좌석은 그 시간대 안에 비워진다.
 * - 임시 적치(S1, S2): 기존 좌석 → 적치 공간(S1), 적치 공간 → 새 좌석(S2). 적치 공간은 S1~S2 시간대 동안 점유된다.
 * - A의 새 좌석을 B가 쓰고 있으면 A의 반입 작업은 B의 비움 작업보다 늦은 시간대여야 한다.
 *   좌석마다 기존 사용자·새 사용자가 최대 한 명이므로 이 의존 관계는 서로 겹치지 않는 '사슬'과 '순환'으로만 이루어진다.
 * - 순환은 구성원 한 명을 임시 적치해야 풀린다.
 *
 * 목표(사전식): 배정 못 한 인원 ↓ → 두 번 옮기는 인원 ↓ → 전체 종료 시각 ↓ → 개인 최대 대기 시간 ↓ → 시각 합 ↓
 *
 * 방법: 자원 제약 리스트 스케줄링(가장 늦게 시작해도 되는 시각이 이른 작업 우선, 같으면 남은 사슬이 긴 작업 우선)을
 * 기본으로, 순환마다 적치 대상 선택을 바꿔 보는 탐색과, 시간이 모자라 막힌 사슬에 적치를 추가하는 보정을 반복한다.
 */
import type { BlockCode } from './types.ts';

export interface SLoc {
  building: string;
  floor: string;
}

export interface SFixed {
  mode: 'direct' | 'staged';
  vacateSlot: number | null;
  moveInSlot: number | null;
  area: number | null;
}

export interface SEmp {
  id: number;
  name: string;
  kind: 'move' | 'new' | 'leave';
  from: SLoc | null;
  to: SLoc | null;
  oldKey: string | null;
  newKey: string | null;
  /** 시간대별 이동 가능 여부 */
  allowed: boolean[];
  /** 고정되지 않은 작업이 시작할 수 있는 가장 이른 시간대 */
  release: number;
  stagingPref: 'auto' | 'force' | 'forbid';
  /** 이미 기존 좌석을 비우고 적치 공간(index)에 짐이 있음 → 반입(S2)만 남음 */
  inStaging: number | null;
  fixed: SFixed | null;
}

export interface SArea {
  id: number;
  name: string;
  loc: SLoc;
  capacity: number;
}

export interface SRes {
  id: number;
  name: string;
  /** null이면 모든 건물 */
  building: string | null;
  appliesTo: 'cross_floor' | 'all';
  /** 시간대별 동시 이용 한도 */
  cap: number[];
}

export interface SolverInput {
  slots: { start: number; end: number }[];
  emps: SEmp[];
  areas: SArea[];
  resources: SRes[];
  seed?: number;
  maxIterations?: number;
  timeBudgetMs?: number;
  slotLabel?: (slot: number) => string;
}

export interface SItem {
  id: number;
  mode: 'direct' | 'staged' | 'blocked';
  vacateSlot: number | null;
  moveInSlot: number | null;
  area: number | null;
  blockerId: number | null;
  reasonCode: BlockCode | null;
  reason: string | null;
  rootId: number | null;
}

export interface SCycle {
  memberIds: number[];
  stagedId: number | null;
  area: number | null;
  blocked: boolean;
  reason: string | null;
}

export interface SolverResult {
  items: SItem[];
  cycles: SCycle[];
  key: number[];
  iterations: number;
  evaluations: number;
}

interface Block {
  code: BlockCode;
  reason: string;
  rootId: number | null;
}

const D = 0;
const S1 = 1;
const S2 = 2;
type OpType = 0 | 1 | 2;

interface Op {
  e: number;
  type: OpType;
  preds: number[];
  succs: number[];
  fixed: number;
  slot: number;
  area: number;
  dead: Block | null;
  lst: number;
  tail: number;
  prio: number;
  readyAt: number;
  predsLeft: number;
  rejEmp: number;
  rejStaging: number;
  rejRes: Map<number, number>;
}

interface Sched {
  modes: Uint8Array;
  ops: Op[];
  vacOp: Int32Array;
  inOp: Int32Array;
  blocks: (Block | null)[];
  /** 다시 계산해야 하는 직원(일부 작업만 배정되었거나 고정 일정 충돌) */
  rerun: [number, Block][];
  key: number[];
}

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function keyLess(a: number[], b: number[]): boolean {
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const x = a[i] ?? 0;
    const y = b[i] ?? 0;
    if (x !== y) return x < y;
  }
  return false;
}

/** 층/건물을 바꾸는 이동인지 (바깥은 null) */
export function crossesFloor(a: SLoc | null, b: SLoc | null): boolean {
  if (!a || !b) return true;
  return a.building !== b.building || a.floor !== b.floor;
}

export function legUsesResource(r: Pick<SRes, 'building' | 'appliesTo'>, from: SLoc | null, to: SLoc | null): boolean {
  const touches = (b: string) => (!!from && from.building === b) || (!!to && to.building === b);
  if (r.appliesTo === 'all') return r.building === null || touches(r.building);
  if (from && to && from.building === to.building) {
    if (from.floor === to.floor) return false;
    return r.building === null || r.building === from.building;
  }
  return r.building === null || touches(r.building);
}

export function solve(input: SolverInput): SolverResult {
  const { slots, emps, areas, resources } = input;
  const T = slots.length;
  const N = emps.length;
  const A = areas.length;
  const label = input.slotLabel ?? ((s: number) => `${s + 1}번째 시간대`);
  const started = Date.now();
  const budget = input.timeBudgetMs ?? 3000;
  const maxIter = input.maxIterations ?? 150;
  const rng = mulberry32(input.seed ?? 1);
  let evaluations = 0;

  // ---- 의존 관계: blocker[i] = i의 새 좌석을 아직 비우지 않은 직원
  const occupant = new Map<string, number>();
  emps.forEach((e, i) => {
    if (e.oldKey && e.inStaging === null) occupant.set(e.oldKey, i);
  });
  const blocker = new Int32Array(N).fill(-1);
  emps.forEach((e, i) => {
    if (e.kind === 'leave' || !e.newKey) return;
    const b = occupant.get(e.newKey);
    if (b !== undefined && b !== i) blocker[i] = b;
  });

  // ---- 직원별 사전 계산
  const firstAllowed = new Int32Array(N).fill(-1);
  const lastAllowed = new Int32Array(N).fill(-1);
  const allowedCount = new Int32Array(N);
  emps.forEach((e, i) => {
    for (let t = Math.max(0, e.release); t < T; t++) {
      if (!e.allowed[t]) continue;
      if (firstAllowed[i] < 0) firstAllowed[i] = t;
      lastAllowed[i] = t;
      allowedCount[i]++;
    }
  });

  const legRes = (from: SLoc | null, to: SLoc | null): number[] => {
    const out: number[] = [];
    resources.forEach((r, ri) => {
      if (legUsesResource(r, from, to)) out.push(ri);
    });
    return out;
  };
  const resD = emps.map((e) => legRes(e.from, e.to));
  const legCache = new Map<number, number[]>();
  const resS1 = (e: number, a: number) => {
    const k = (e * (A + 1) + a) * 2;
    let v = legCache.get(k);
    if (!v) legCache.set(k, (v = legRes(emps[e].from, areas[a].loc)));
    return v;
  };
  const resS2 = (e: number, a: number) => {
    const k = (e * (A + 1) + a) * 2 + 1;
    let v = legCache.get(k);
    if (!v) legCache.set(k, (v = legRes(areas[a].loc, emps[e].to)));
    return v;
  };
  const areaCost = (e: number, a: number) =>
    Number(crossesFloor(emps[e].from, areas[a].loc)) + Number(crossesFloor(areas[a].loc, emps[e].to));
  const areaOrderCache = new Map<number, number[]>();
  const areaOrder = (e: number): number[] => {
    let v = areaOrderCache.get(e);
    if (!v) {
      const sameBuilding = (a: number) =>
        areas[a].loc.building === emps[e].from?.building || areas[a].loc.building === emps[e].to?.building ? 0 : 1;
      v = areas
        .map((_, a) => a)
        .filter((a) => areas[a].capacity > 0)
        .sort((x, y) => areaCost(e, x) - areaCost(e, y) || sameBuilding(x) - sameBuilding(y) || areas[y].capacity - areas[x].capacity);
      areaOrderCache.set(e, v);
    }
    return v;
  };
  const totalAreaCap = areas.reduce((s, a) => s + Math.max(0, a.capacity), 0);

  // ---- 방식과 무관한 사전 차단
  const basePre: (Block | null)[] = new Array(N).fill(null);
  emps.forEach((e, i) => {
    if (e.fixed) return;
    if (lastAllowed[i] < 0)
      basePre[i] = {
        code: 'NO_TIME',
        reason:
          T === 0
            ? '이사 가능 시간이 없습니다.'
            : '이사 가능 시간 중 이 직원이 이동할 수 있는 시간대가 없습니다 (이동 불가 시간·지정 이동 시간 확인).',
        rootId: null,
      };
  });

  // ---- 기본 방식
  const baseModes = new Uint8Array(N);
  const lockedMode = new Uint8Array(N); // 1이면 방식 변경 불가
  emps.forEach((e, i) => {
    if (e.fixed) {
      baseModes[i] = e.fixed.mode === 'staged' ? 1 : 0;
      lockedMode[i] = 1;
    } else if (e.inStaging !== null) {
      baseModes[i] = 1;
      lockedMode[i] = 1;
    } else if (e.stagingPref === 'force' && e.kind === 'move') {
      baseModes[i] = 1;
      lockedMode[i] = 1;
    } else if (e.kind !== 'move' || e.stagingPref === 'forbid') {
      lockedMode[i] = 1;
    }
  });
  const stageable = (i: number) =>
    totalAreaCap > 0 && !lockedMode[i] && emps[i].kind === 'move' && allowedCount[i] >= 2 && !basePre[i];

  // ---- 순환 찾기
  const cycles: number[][] = [];
  {
    const state = new Int8Array(N);
    for (let s = 0; s < N; s++) {
      if (state[s]) continue;
      const path: number[] = [];
      let j = s;
      while (j >= 0 && state[j] === 0) {
        state[j] = 1;
        path.push(j);
        j = blocker[j];
      }
      if (j >= 0 && state[j] === 1) cycles.push(path.slice(path.indexOf(j)));
      for (const p of path) state[p] = 2;
    }
  }
  const inCycle = new Uint8Array(N);
  for (const c of cycles) for (const m of c) inCycle[m] = 1;
  const names = (list: number[]) => list.map((i) => emps[i].name).join(' → ');
  interface CycleChoice {
    members: number[];
    cands: number[];
  }
  const choosable: CycleChoice[] = [];
  const breakerOf = new Int32Array(cycles.length).fill(-1);
  cycles.forEach((members, ci) => {
    if (members.some((m) => baseModes[m] === 1)) return; // 이미 적치 경유 직원이 있어 풀림
    const cands = members.filter(stageable);
    if (totalAreaCap === 0 || cands.length === 0) {
      let why: string;
      if (areas.length === 0) why = '등록된 임시 적치 공간이 없습니다.';
      else if (totalAreaCap === 0) why = '임시 적치 공간의 수용 인원이 모두 0입니다.';
      else {
        const forbid = members.filter((m) => emps[m].stagingPref === 'forbid').length;
        const pinned = members.filter((m) => emps[m].fixed).length;
        const short = members.filter((m) => allowedCount[m] < 2).length;
        const parts = [
          forbid && `임시 적치 불가 ${forbid}명`,
          pinned && `직접 이동으로 고정 ${pinned}명`,
          short && `두 번 옮길 시간이 없는 ${short}명`,
        ].filter(Boolean);
        why = `임시 적치할 수 있는 구성원이 없습니다 (${parts.join(', ')}).`;
      }
      const reason = `${names(members)} → ${emps[members[0]].name}: 서로의 자리를 기다리는 순환입니다. 순환을 풀려면 한 명의 짐을 임시 적치해야 하지만 ${why}`;
      for (const m of members) if (!basePre[m]) basePre[m] = { code: 'CYCLE_NO_STAGING', reason, rootId: null };
      return;
    }
    // 적치 대상 우선순위: 엘리베이터 추가 이용이 적고, 시간 여유가 많은 직원
    const score = (m: number) => {
      let best = Infinity;
      for (const a of areaOrder(m)) best = Math.min(best, areaCost(m, a));
      const extra = best - Number(crossesFloor(emps[m].from, emps[m].to));
      return extra * 10 + (1 - allowedCount[m] / Math.max(1, T)) * 5;
    };
    cands.sort((x, y) => score(x) - score(y) || x - y);
    breakerOf[ci] = choosable.length;
    choosable.push({ members, cands });
  });

  // ---- 한 번의 일정 생성
  function schedule(modes: Uint8Array, pre: (Block | null)[], noise: (() => number) | null): Sched {
    const ops: Op[] = [];
    const vacOp = new Int32Array(N).fill(-1);
    const inOp = new Int32Array(N).fill(-1);
    const mk = (e: number, type: OpType, fixed: number): number => {
      ops.push({
        e,
        type,
        preds: [],
        succs: [],
        fixed,
        slot: -1,
        area: -1,
        dead: null,
        lst: 0,
        tail: 0,
        prio: 0,
        readyAt: Math.max(0, emps[e].release),
        predsLeft: 0,
        rejEmp: 0,
        rejStaging: 0,
        rejRes: new Map(),
      });
      return ops.length - 1;
    };
    for (let i = 0; i < N; i++) {
      if (pre[i]) continue;
      const e = emps[i];
      const f = e.fixed;
      if (modes[i] === 0) {
        const fs = f ? (e.kind === 'new' ? f.moveInSlot : f.vacateSlot) ?? -1 : -1;
        const o = mk(i, D, fs);
        if (e.kind !== 'new') vacOp[i] = o;
        if (e.kind !== 'leave') inOp[i] = o;
      } else {
        if (e.inStaging === null) {
          const o1 = mk(i, S1, f ? f.vacateSlot ?? -1 : -1);
          if (f && f.area !== null) ops[o1].area = f.area;
          vacOp[i] = o1;
        }
        const o2 = mk(i, S2, f ? f.moveInSlot ?? -1 : -1);
        if (e.inStaging !== null) ops[o2].area = e.inStaging;
        else if (f && f.area !== null) ops[o2].area = f.area;
        inOp[i] = o2;
        if (vacOp[i] >= 0) link(vacOp[i], o2);
      }
    }
    function link(p: number, s: number) {
      ops[p].succs.push(s);
      ops[s].preds.push(p);
    }
    for (let i = 0; i < N; i++) {
      if (pre[i] || inOp[i] < 0) continue;
      const b = blocker[i];
      if (b < 0) continue;
      if (pre[b]) {
        ops[inOp[i]].dead = {
          code: 'CASCADE',
          reason: `새 좌석을 쓰는 ${emps[b].name}의 이동이 배정되지 않아 이동할 수 없습니다.`,
          rootId: pre[b]!.rootId ?? emps[b].id,
        };
      } else if (vacOp[b] >= 0) link(vacOp[b], inOp[i]);
    }

    // 위상 정렬
    const indeg = ops.map((o) => o.preds.length);
    const topo: number[] = [];
    for (let o = 0; o < ops.length; o++) if (indeg[o] === 0) topo.push(o);
    for (let k = 0; k < topo.length; k++)
      for (const s of ops[topo[k]].succs) if (--indeg[s] === 0) topo.push(s);
    if (topo.length < ops.length) {
      const inTopo = new Uint8Array(ops.length);
      for (const o of topo) inTopo[o] = 1;
      for (let o = 0; o < ops.length; o++)
        if (!inTopo[o]) {
          ops[o].dead = { code: 'CYCLE_NO_STAGING', reason: '서로의 자리를 기다리는 순환이 풀리지 않았습니다.', rootId: null };
          topo.push(o);
        }
    }
    for (const o of topo) {
      const op = ops[o];
      if (op.dead) continue;
      for (const p of op.preds) {
        const pd = ops[p].dead;
        if (pd) {
          op.dead =
            ops[p].e === op.e
              ? pd
              : {
                  code: 'CASCADE',
                  reason: `새 좌석을 쓰는 ${emps[ops[p].e].name}의 이동이 배정되지 않아 이동할 수 없습니다.`,
                  rootId: pd.rootId ?? emps[ops[p].e].id,
                };
          break;
        }
      }
    }
    // 가장 늦은 시작 가능 시간대(LST)와 남은 사슬 길이
    for (let k = topo.length - 1; k >= 0; k--) {
      const op = ops[topo[k]];
      let last = op.fixed >= 0 ? op.fixed : lastAllowed[op.e];
      let tail = 0;
      for (const s of op.succs) {
        last = Math.min(last, ops[s].lst - 1);
        tail = Math.max(tail, ops[s].tail);
      }
      op.lst = op.fixed >= 0 ? op.fixed : last;
      op.tail = tail + 1;
      op.prio = op.lst * 4096 - Math.min(op.tail, 4000) + (noise ? noise() * 0.9 : 0);
    }
    for (const op of ops) op.predsLeft = op.preds.length;

    const used = resources.map(() => new Int32Array(T));
    const fixedOcc = areas.map(() => new Int32Array(T + 1));
    const open = new Int32Array(A);
    const closes: number[][] = Array.from({ length: T + 1 }, () => []);
    const rerun: [number, Block][] = [];
    const conflict = new Map<number, Block>();
    const resName = (ri: number) => resources[ri].name;
    const hasRoom = (list: number[], t: number) => list.every((ri) => used[ri][t] + 1 <= resources[ri].cap[t]);
    const consume = (list: number[], t: number, d: number) => {
      for (const ri of list) used[ri][t] += d;
    };
    const opRes = (op: Op): number[] =>
      op.type === D ? resD[op.e] : op.area < 0 ? [] : op.type === S1 ? resS1(op.e, op.area) : resS2(op.e, op.area);

    // 고정 작업 배치
    for (const op of ops) {
      if (op.fixed < 0 || op.dead) continue;
      const e = emps[op.e];
      if (op.fixed >= T || !e.allowed[op.fixed]) {
        conflict.set(op.e, {
          code: 'PIN_CONFLICT',
          reason: `고정한 일정(${op.fixed < T ? label(op.fixed) : '범위 밖'})이 이사 가능 시간이나 이 직원의 시간 조건과 맞지 않습니다.`,
          rootId: null,
        });
        continue;
      }
      if (op.type !== D && op.area < 0) {
        conflict.set(op.e, { code: 'PIN_CONFLICT', reason: '고정한 임시 적치 일정에 적치 공간이 없습니다.', rootId: null });
        continue;
      }
      const list = opRes(op);
      const full = list.find((ri) => used[ri][op.fixed] + 1 > resources[ri].cap[op.fixed]);
      if (full !== undefined) {
        conflict.set(op.e, {
          code: 'PIN_CONFLICT',
          reason: `고정한 일정(${label(op.fixed)})이 ${resName(full)} 수용 한도를 넘습니다.`,
          rootId: null,
        });
        continue;
      }
      consume(list, op.fixed, 1);
      op.slot = op.fixed;
    }
    // 고정된 적치 점유 구간
    for (let i = 0; i < N; i++) {
      if (pre[i] || modes[i] !== 1 || conflict.has(i)) continue;
      const o2 = ops[inOp[i]];
      const startSlot = vacOp[i] >= 0 ? ops[vacOp[i]].slot : 0;
      if (o2.fixed >= 0 && o2.slot >= 0 && startSlot >= 0 && o2.area >= 0) {
        for (let t = startSlot; t <= o2.slot; t++) fixedOcc[o2.area][t]++;
      } else if (emps[i].inStaging !== null && o2.fixed < 0) {
        open[emps[i].inStaging!]++;
      }
    }
    for (let a = 0; a < A; a++) {
      for (let t = 0; t < T; t++) {
        if (fixedOcc[a][t] + open[a] > areas[a].capacity) {
          for (let i = 0; i < N; i++) {
            if (pre[i] || modes[i] !== 1 || conflict.has(i) || !emps[i].fixed) continue;
            if (ops[inOp[i]].area === a)
              conflict.set(i, { code: 'PIN_CONFLICT', reason: `고정한 일정 때문에 ${areas[a].name} 수용 인원을 넘습니다.`, rootId: null });
          }
          break;
        }
      }
    }
    if (conflict.size) {
      for (const [i, b] of conflict) rerun.push([i, b]);
      return { modes, ops, vacOp, inOp, blocks: [], rerun, key: [Infinity] };
    }
    // 이후 시점의 고정 점유 최댓값
    const sufMax = fixedOcc.map((arr) => {
      const out = new Int32Array(T + 1);
      for (let t = T - 1; t >= 0; t--) out[t] = Math.max(arr[t], out[t + 1]);
      return out;
    });

    let avail: number[] = [];
    const release = (o: number) => {
      const op = ops[o];
      for (const s of op.succs) {
        const so = ops[s];
        so.predsLeft--;
        so.readyAt = Math.max(so.readyAt, op.slot + 1);
        if (so.predsLeft === 0 && so.fixed < 0 && !so.dead) avail.push(s);
      }
    };
    for (let o = 0; o < ops.length; o++) {
      const op = ops[o];
      if (op.dead) continue;
      if (op.fixed >= 0) release(o);
    }
    for (let o = 0; o < ops.length; o++) {
      const op = ops[o];
      if (!op.dead && op.fixed < 0 && op.predsLeft === 0) avail.push(o);
    }

    const place = (o: number, t: number): boolean => {
      const op = ops[o];
      const e = emps[op.e];
      if (!e.allowed[t]) {
        op.rejEmp++;
        return false;
      }
      if (op.type === S1) {
        let chosen = -1;
        let stagingBlocked = false;
        let resBlocked = -1;
        for (const a of areaOrder(op.e)) {
          if (open[a] + sufMax[a][t] + 1 > areas[a].capacity) {
            stagingBlocked = true;
            continue;
          }
          const list = resS1(op.e, a);
          const full = list.find((ri) => used[ri][t] + 1 > resources[ri].cap[t]);
          if (full !== undefined) {
            resBlocked = full;
            continue;
          }
          chosen = a;
          break;
        }
        if (chosen < 0) {
          if (resBlocked >= 0) op.rejRes.set(resBlocked, (op.rejRes.get(resBlocked) ?? 0) + 1);
          else if (stagingBlocked || areaOrder(op.e).length === 0) op.rejStaging++;
          return false;
        }
        op.area = chosen;
        for (const s of op.succs) if (ops[s].e === op.e) ops[s].area = chosen;
        consume(resS1(op.e, chosen), t, 1);
        open[chosen]++;
        op.slot = t;
        return true;
      }
      const list = opRes(op);
      const full = list.find((ri) => used[ri][t] + 1 > resources[ri].cap[t]);
      if (full !== undefined) {
        op.rejRes.set(full, (op.rejRes.get(full) ?? 0) + 1);
        return false;
      }
      consume(list, t, 1);
      op.slot = t;
      if (op.type === S2 && op.area >= 0) closes[t + 1].push(op.area);
      return true;
    };

    for (let t = 0; t < T; t++) {
      for (const a of closes[t]) open[a]--;
      avail = avail.filter((o) => ops[o].slot < 0);
      const cands = avail.filter((o) => ops[o].readyAt <= t).sort((x, y) => ops[x].prio - ops[y].prio);
      for (const o of cands) if (place(o, t)) release(o);
    }

    // S1을 가능한 한 늦춰 적치 점유와 대기 시간을 줄인다
    for (const op of ops) {
      if (op.type !== S1 || op.slot < 0 || op.fixed >= 0) continue;
      let limit = T - 1;
      for (const s of op.succs) if (ops[s].slot >= 0) limit = Math.min(limit, ops[s].slot - 1);
      const list = resS1(op.e, op.area);
      for (let t = limit; t > op.slot; t--) {
        if (!emps[op.e].allowed[t]) continue;
        if (!hasRoom(list, t)) continue;
        consume(list, op.slot, -1);
        consume(list, t, 1);
        op.slot = t;
        break;
      }
    }

    retimeSplits(modes, pre, ops, vacOp, inOp, hasRoom, consume);
    retimeCycles(modes, pre, ops, vacOp, inOp, used, hasRoom, consume, opRes);

    // 막힌 작업의 원인
    const opBlock: (Block | null)[] = new Array(ops.length).fill(null);
    for (const o of topo) {
      const op = ops[o];
      if (op.dead) {
        opBlock[o] = op.dead;
        continue;
      }
      if (op.slot >= 0) {
        // 고정 작업의 선행 조건 확인
        if (op.fixed >= 0) {
          for (const p of op.preds) {
            const po = ops[p];
            if (po.e === op.e) continue;
            if (po.slot < 0 || po.slot >= op.slot) {
              rerun.push([
                op.e,
                {
                  code: 'PIN_CONFLICT',
                  reason:
                    po.slot < 0
                      ? `고정한 일정(${label(op.slot)})의 새 좌석을 쓰는 ${emps[po.e].name}의 이동이 배정되지 않았습니다.`
                      : `고정한 일정(${label(op.slot)}) 전에 새 좌석을 쓰는 ${emps[po.e].name}이(가) 자리를 비울 수 없습니다(가장 이른 비움 ${label(po.slot)}).`,
                  rootId: emps[po.e].id,
                },
              ]);
            }
          }
        }
        continue;
      }
      const unplacedPred = op.preds.find((p) => ops[p].slot < 0);
      if (unplacedPred !== undefined) {
        const pb = opBlock[unplacedPred];
        opBlock[o] =
          ops[unplacedPred].e === op.e && pb
            ? pb
            : {
                code: 'CASCADE',
                reason: `새 좌석을 쓰는 ${emps[ops[unplacedPred].e].name}의 자리 비움이 배정되지 않아 이동할 수 없습니다.`,
                rootId: pb?.rootId ?? emps[ops[unplacedPred].e].id,
              };
        continue;
      }
      const seatPred = op.preds.find((p) => ops[p].e !== op.e);
      const rootId = seatPred !== undefined ? emps[ops[seatPred].e].id : null;
      if (op.readyAt > lastAllowed[op.e]) {
        if (op.readyAt >= T)
          opBlock[o] = {
            code: 'OUT_OF_TIME',
            reason: `새 좌석이 이사 가능 시간이 끝날 때까지 비워지지 않습니다${seatPred !== undefined ? ` (${emps[ops[seatPred].e].name}의 자리 비움이 ${label(ops[seatPred].slot)})` : ''}.`,
            rootId,
          };
        else
          opBlock[o] = {
            code: 'WINDOW_MISSED',
            reason: `새 좌석이 ${label(op.readyAt)}부터 비지만, 이 직원은 그 이후에 이동할 수 있는 시간대가 없습니다 (지정 이동 시간·이동 불가 시간).`,
            rootId,
          };
        continue;
      }
      let worstRes = -1;
      let worstResN = 0;
      for (const [ri, n] of op.rejRes)
        if (n > worstResN) {
          worstRes = ri;
          worstResN = n;
        }
      if (worstResN >= op.rejStaging && worstResN > 0)
        opBlock[o] = {
          code: 'CAPACITY',
          reason: `${resName(worstRes)} 동시 이용 한도가 가득 차 이사 가능 시간 안에 배정하지 못했습니다.`,
          rootId: null,
        };
      else if (op.rejStaging > 0)
        opBlock[o] = { code: 'STAGING_FULL', reason: '임시 적치 공간이 가득 차 배정하지 못했습니다.', rootId: null };
      else
        opBlock[o] = {
          code: 'WINDOW_MISSED',
          reason: '이 직원이 이동할 수 있는 시간대(이동 불가 시간 제외) 안에 배정하지 못했습니다.',
          rootId,
        };
    }

    const blocks: (Block | null)[] = new Array(N).fill(null);
    for (let i = 0; i < N; i++) {
      if (pre[i]) {
        blocks[i] = pre[i];
        continue;
      }
      const list = [vacOp[i], inOp[i]].filter((o, k, arr) => o >= 0 && arr.indexOf(o) === k);
      const bad = list.find((o) => opBlock[o]);
      if (bad !== undefined) {
        blocks[i] = opBlock[bad];
        if (list.some((o) => ops[o].slot >= 0)) rerun.push([i, opBlock[bad]!]);
      }
    }

    // 평가 키
    let blocked = 0;
    let staged = 0;
    let makespan = 0;
    let maxWait = 0;
    let sum = 0;
    for (let i = 0; i < N; i++) {
      if (blocks[i]) {
        blocked++;
        continue;
      }
      if (modes[i] === 1) {
        staged++;
        const s2 = ops[inOp[i]].slot;
        const s1 = vacOp[i] >= 0 ? ops[vacOp[i]].slot : Math.min(Math.max(0, emps[i].release), T - 1);
        maxWait = Math.max(maxWait, slots[s2].start - slots[s1].start);
      }
    }
    for (const op of ops) {
      if (op.slot < 0 || blocks[op.e]) continue;
      makespan = Math.max(makespan, op.slot + 1);
      sum += op.slot;
    }
    return { modes, ops, vacOp, inOp, blocks, rerun, key: [blocked, staged, makespan, maxWait, sum] };
  }

  /**
   * 순환이 아닌 곳의 임시 적치(긴 사슬을 둘로 나누는 적치): 적치 반입(S1) 뒤에 줄줄이 이어지는 직접 이동 사슬을 S1과 함께
   * 늦춰, 전체 종료 시각과 다른 작업을 건드리지 않는 범위에서 짐이 적치 공간에 머무는 시간을 줄인다.
   */
  function retimeSplits(
    modes: Uint8Array,
    pre: (Block | null)[],
    ops: Op[],
    vacOp: Int32Array,
    inOp: Int32Array,
    hasRoom: (list: number[], t: number) => boolean,
    consume: (list: number[], t: number, d: number) => void,
  ) {
    let maxSlot = -1;
    for (const op of ops) if (op.slot > maxSlot) maxSlot = op.slot;
    for (let x = 0; x < N; x++) {
      if (pre[x] || modes[x] !== 1 || inCycle[x] || emps[x].fixed || emps[x].inStaging !== null) continue;
      const s1 = vacOp[x];
      const s2 = inOp[x];
      if (s1 < 0 || s2 < 0 || ops[s1].slot < 0 || ops[s2].slot < 0 || ops[s1].area < 0) continue;
      // S1 뒤에 이어지는 직접 이동 사슬과, 사슬이 끝나야 하는 시간대
      const chain: number[] = [];
      let bound = maxSlot;
      let ok = true;
      for (let cur = s1; ; ) {
        const next = ops[cur].succs.filter((o) => ops[o].e !== ops[cur].e);
        if (!next.length) break;
        const nx = ops[next[0]];
        if (next.length > 1 || nx.slot < 0 || nx.dead) {
          ok = false;
          break;
        }
        if (nx.type !== D || nx.fixed >= 0) {
          bound = Math.min(bound, nx.slot - 1);
          break;
        }
        chain.push(next[0]);
        cur = next[0];
      }
      if (!ok) continue;
      const resX = resS1(x, ops[s1].area);
      const curS1 = ops[s1].slot;
      consume(resX, curS1, -1);
      for (const o of chain) consume(resD[ops[o].e], ops[o].slot, -1);
      let best: number[] | null = null;
      for (let t0 = ops[s2].slot - 1; t0 > curS1 && !best; t0--) {
        if (!emps[x].allowed[t0] || t0 < emps[x].release || !hasRoom(resX, t0)) continue;
        const placed = [t0];
        let prev = t0;
        for (const o of chain) {
          const e = ops[o].e;
          let found = -1;
          for (let t = prev + 1; t <= bound; t++)
            if (emps[e].allowed[t] && t >= emps[e].release && hasRoom(resD[e], t)) {
              found = t;
              break;
            }
          if (found < 0) break;
          placed.push(found);
          prev = found;
        }
        if (placed.length === chain.length + 1) best = placed;
      }
      if (best) {
        ops[s1].slot = best[0];
        chain.forEach((o, k) => (ops[o].slot = best![k + 1]));
      }
      consume(resX, ops[s1].slot, 1);
      for (const o of chain) consume(resD[ops[o].e], ops[o].slot, 1);
    }
  }

  /**
   * 순환은 바깥과 순서 의존이 없고 자원 한도로만 다른 이동과 얽힌다. 그래서 순환 하나(적치 반입 → 구성원 이동 → 적치 반출)를
   * 통째로 남은 한도 안에서 다시 놓아, 전체 종료 시각을 늦추지 않는 범위에서 적치 대기 시간이 가장 짧은 시점을 고른다.
   */
  function retimeCycles(
    modes: Uint8Array,
    pre: (Block | null)[],
    ops: Op[],
    vacOp: Int32Array,
    inOp: Int32Array,
    used: Int32Array[],
    hasRoom: (list: number[], t: number) => boolean,
    consume: (list: number[], t: number, d: number) => void,
    opRes: (op: Op) => number[],
  ) {
    if (!cycles.length || T === 0) return;
    void used;
    let maxSlot = -1;
    for (const op of ops) if (op.slot > maxSlot) maxSlot = op.slot;
    // 적치 공간 시간대별 점유
    const occ = areas.map(() => new Int32Array(T));
    const addOcc = (i: number, d: number) => {
      const o2 = ops[inOp[i]];
      const a = o2.area;
      if (a < 0) return;
      const s1 = vacOp[i] >= 0 ? ops[vacOp[i]].slot : 0;
      if (s1 < 0) return;
      const s2 = o2.slot >= 0 ? o2.slot : T - 1;
      for (let t = s1; t <= s2; t++) occ[a][t] += d;
    };
    for (let i = 0; i < N; i++) if (!pre[i] && modes[i] === 1 && inOp[i] >= 0) addOcc(i, 1);

    for (const members of cycles) {
      if (members.some((m) => pre[m] || emps[m].fixed || emps[m].inStaging !== null)) continue;
      const staged = members.filter((m) => modes[m] === 1);
      if (staged.length !== 1) continue;
      const x = staged[0];
      const seq = [vacOp[x], ...members.filter((m) => m !== x).map((m) => vacOp[m]), inOp[x]];
      if (seq.some((o) => o < 0 || ops[o].slot < 0)) continue;
      seq.sort((p, q) => ops[p].slot - ops[q].slot);
      const curWait = slots[ops[seq[seq.length - 1]].slot].start - slots[ops[seq[0]].slot].start;
      const curEnd = ops[seq[seq.length - 1]].slot;
      // 현재 배치를 빼고 다시 놓아 본다
      addOcc(x, -1);
      for (const o of seq) consume(opRes(ops[o]), ops[o].slot, -1);
      let best: { slots: number[]; area: number; wait: number; end: number } | null = null;
      for (const a of areaOrder(x)) {
        const resOf = (o: number) => {
          const op = ops[o];
          return op.type === D ? resD[op.e] : op.type === S1 ? resS1(op.e, a) : resS2(op.e, a);
        };
        for (let t0 = 0; t0 < T; t0++) {
          const placed: number[] = [];
          let prev = t0 - 1;
          for (const o of seq) {
            let found = -1;
            for (let t = prev + 1; t <= maxSlot; t++) {
              if (emps[ops[o].e].allowed[t] && t >= emps[ops[o].e].release && hasRoom(resOf(o), t)) {
                found = t;
                break;
              }
            }
            if (found < 0) break;
            placed.push(found);
            prev = found;
          }
          if (placed.length !== seq.length) break; // 더 늦게 시작해도 들어가지 않음
          const s1 = placed[0];
          const s2 = placed[placed.length - 1];
          let fits = true;
          for (let t = s1; t <= s2 && fits; t++) if (occ[a][t] + 1 > areas[a].capacity) fits = false;
          if (!fits) continue;
          const wait = slots[s2].start - slots[s1].start;
          if (!best || wait < best.wait || (wait === best.wait && s2 < best.end)) best = { slots: placed, area: a, wait, end: s2 };
        }
      }
      if (best && (best.wait < curWait || (best.wait === curWait && best.end < curEnd))) {
        seq.forEach((o, k) => {
          ops[o].slot = best!.slots[k];
          if (ops[o].type !== D) ops[o].area = best!.area;
        });
      }
      for (const o of seq) consume(opRes(ops[o]), ops[o].slot, 1);
      addOcc(x, 1);
    }
  }

  function evaluate(modes: Uint8Array, noise: (() => number) | null): Sched {
    evaluations++;
    const pre = basePre.slice();
    let s = schedule(modes, pre, noise);
    for (let k = 0; k < N + 2 && s.rerun.length; k++) {
      for (const [i, b] of s.rerun) if (!pre[i]) pre[i] = b;
      s = schedule(modes, pre, noise);
    }
    return s;
  }

  interface State {
    sched: Sched;
    breakers: Int32Array;
    extras: Set<number>;
  }

  const buildModes = (breakers: Int32Array, extras: Set<number>) => {
    const m = baseModes.slice();
    choosable.forEach((c, k) => {
      m[c.cands[breakers[k]]] = 1;
    });
    for (const x of extras) m[x] = 1;
    return m;
  };

  const fixableCodes = new Set<BlockCode>(['OUT_OF_TIME', 'WINDOW_MISSED']);

  function repair(st: State, noise: (() => number) | null): State {
    for (let round = 0; round < 40; round++) {
      if (Date.now() - started > budget) break;
      const targets: number[] = [];
      st.sched.blocks.forEach((b, i) => {
        if (b && fixableCodes.has(b.code) && !basePre[i]) targets.push(i);
      });
      if (!targets.length) break;
      targets.sort((x, y) => lastAllowed[x] - lastAllowed[y] || x - y);
      let improved: State | null = null;
      for (const target of targets.slice(0, 3)) {
        const upstream: number[] = [];
        const seen = new Set<number>([target]);
        for (let j = blocker[target]; j >= 0 && !seen.has(j) && upstream.length < 80; j = blocker[j]) {
          seen.add(j);
          if (stageable(j) && st.sched.modes[j] === 0) upstream.push(j);
        }
        if (!upstream.length) continue;
        const picks = new Set<number>(upstream.slice(0, 3));
        for (let q = 1; q <= 3; q++) picks.add(upstream[Math.floor((upstream.length * q) / 4)]);
        for (const c of picks) {
          if (c === undefined) continue;
          const extras = new Set(st.extras);
          extras.add(c);
          const sched = evaluate(buildModes(st.breakers, extras), noise);
          if (keyLess(sched.key, (improved ?? st).sched.key)) improved = { sched, breakers: st.breakers, extras };
        }
        if (improved) break;
      }
      if (!improved) break;
      st = improved;
    }
    return st;
  }

  function prune(st: State, noise: (() => number) | null): State {
    for (const x of [...st.extras]) {
      const extras = new Set(st.extras);
      extras.delete(x);
      const sched = evaluate(buildModes(st.breakers, extras), noise);
      if (!keyLess(st.sched.key, sched.key)) st = { sched, breakers: st.breakers, extras };
    }
    return st;
  }

  const breakers0 = new Int32Array(choosable.length);
  let best: State = { sched: evaluate(buildModes(breakers0, new Set()), null), breakers: breakers0, extras: new Set() };
  best = prune(repair(best, null), null);

  let iterations = 0;
  const canVary = choosable.some((c) => c.cands.length > 1) || resources.length > 0 || areas.length > 1 || best.sched.key[0] > 0;
  if (canVary) {
    for (let it = 0; it < maxIter && Date.now() - started < budget; it++) {
      iterations++;
      const breakers = best.breakers.slice();
      const multi = choosable.map((c, k) => k).filter((k) => choosable[k].cands.length > 1);
      if (multi.length && rng() < 0.75) {
        const flips = 1 + Math.floor(rng() * Math.min(3, multi.length));
        for (let f = 0; f < flips; f++) {
          const k = multi[Math.floor(rng() * multi.length)];
          breakers[k] = Math.floor(rng() * choosable[k].cands.length);
        }
      }
      const seed = Math.floor(rng() * 2 ** 31);
      const noise = mulberry32(seed);
      const extras = new Set([...best.extras].filter((x) => !choosable.some((c, k) => c.cands[breakers[k]] === x)));
      let st: State = { sched: evaluate(buildModes(breakers, extras), noise), breakers, extras };
      st = prune(repair(st, noise), noise);
      if (keyLess(st.sched.key, best.sched.key)) best = st;
    }
  }

  // ---- 결과
  const s = best.sched;
  const items: SItem[] = emps.map((e, i) => {
    const b = s.blocks[i];
    const blockerId = blocker[i] >= 0 ? emps[blocker[i]].id : null;
    if (b) {
      return {
        id: e.id,
        mode: 'blocked',
        vacateSlot: null,
        moveInSlot: null,
        area: null,
        blockerId,
        reasonCode: b.code,
        reason: b.reason,
        rootId: b.rootId,
      };
    }
    const v = s.vacOp[i] >= 0 ? s.ops[s.vacOp[i]] : null;
    const m = s.inOp[i] >= 0 ? s.ops[s.inOp[i]] : null;
    const staged = s.modes[i] === 1;
    return {
      id: e.id,
      mode: staged ? 'staged' : 'direct',
      vacateSlot: v ? v.slot : null,
      moveInSlot: m ? m.slot : null,
      area: staged ? (m!.area >= 0 ? m!.area : null) : null,
      blockerId,
      reasonCode: null,
      reason: null,
      rootId: null,
    };
  });
  const outCycles: SCycle[] = cycles.map((members) => {
    const stagedM = members.find((m) => s.modes[m] === 1 && !s.blocks[m]);
    const blockedM = members.find((m) => s.blocks[m]);
    return {
      memberIds: members.map((m) => emps[m].id),
      stagedId: stagedM !== undefined ? emps[stagedM].id : null,
      area: stagedM !== undefined ? items[stagedM].area : null,
      blocked: blockedM !== undefined,
      reason: blockedM !== undefined ? s.blocks[blockedM]!.reason : null,
    };
  });
  return { items, cycles: outCycles, key: s.key, iterations, evaluations };
}
