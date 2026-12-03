import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { computeLive } from '../shared/live.ts';
import { checkPlan, generatePlan, type PlanningData } from '../shared/planning.ts';
import { buildSlots } from '../shared/slots.ts';
import type { Employee, Progress } from '../shared/types.ts';
import { sampleAreas, sampleEmployees, sampleResources } from '../scripts/sampleData.ts';
import { area, asPlan, DAY, elevator, emp, project, resetIds } from './helpers.ts';

function rng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** 좌석 순열로 사슬·순환·신규·퇴거가 섞인 배치표를 만든다 */
export function randomInstance(seed: number, n: number, opts: { tight?: boolean } = {}): PlanningData {
  resetIds();
  const r = rng(seed);
  const pick = <T>(arr: T[]) => arr[Math.floor(r() * arr.length)];
  const seats: string[] = [];
  for (const b of ['본관', '별관'])
    for (const f of ['3', '4', '5'])
      for (const z of ['A', 'B'])
        for (let k = 1; k <= Math.ceil(n / 6) + 4; k++) seats.push(`${b}|${f}|${z}|${k}`);
  // 섞기
  for (let i = seats.length - 1; i > 0; i--) {
    const j = Math.floor(r() * (i + 1));
    [seats[i], seats[j]] = [seats[j], seats[i]];
  }
  const cur = seats.slice(0, n);
  const pool = [...cur, ...seats.slice(n, n + Math.ceil(n * 0.3))];
  // 새 좌석: pool에서 겹치지 않게
  for (let i = pool.length - 1; i > 0; i--) {
    const j = Math.floor(r() * (i + 1));
    [pool[i], pool[j]] = [pool[j], pool[i]];
  }
  const list: Employee[] = [];
  let used = 0;
  for (let i = 0; i < n; i++) {
    const kindRoll = r();
    let next: string | null = pool[used++] ?? null;
    let c: string | null = cur[i];
    if (kindRoll < 0.05) next = null; // 비우기만
    else if (kindRoll < 0.1) {
      next = c; // 유지 → 다른 사람이 이 좌석을 새 좌석으로 받으면 안 되므로 새 좌석과 충돌 시 이동으로 바꿈
    }
    const extra: Partial<Employee> = {};
    if (r() < 0.1) extra.unavailableText = `${pick(['09', '10', '11', '13', '14'])}:00~${pick(['10', '12', '15'])}:30`;
    if (r() < 0.05) extra.mandatoryText = `${pick(['10', '11', '13'])}:00~${pick(['14', '15', '16'])}:00`;
    if (r() < 0.03) extra.stagingPref = 'forbid';
    list.push(emp(`직원${i}`, c, next, extra));
  }
  // 신규 입주
  for (let k = 0; k < Math.ceil(n * 0.05); k++) {
    const s = pool[used++];
    if (s) list.push(emp(`신규${k}`, null, s));
  }
  // 유지 직원 좌석을 새 좌석으로 받는 사람은 빈 좌석으로 보낸다
  const stayCur = new Set(list.filter((e) => e.curNumber && `${e.curBuilding}|${e.curFloor}|${e.curZone}|${e.curNumber}` === `${e.newBuilding}|${e.newFloor}|${e.newZone}|${e.newNumber}`).map((e) => `${e.curBuilding}|${e.curFloor}|${e.curZone}|${e.curNumber}`));
  const spare = seats.slice(n + Math.ceil(n * 0.3));
  for (const e of list) {
    const nk = `${e.newBuilding}|${e.newFloor}|${e.newZone}|${e.newNumber}`;
    const ck = `${e.curBuilding}|${e.curFloor}|${e.curZone}|${e.curNumber}`;
    if (stayCur.has(nk) && nk !== ck) {
      const [b, f, z, num] = spare.pop()!.split('|');
      Object.assign(e, { newBuilding: b, newFloor: f, newZone: z, newNumber: num });
    }
  }
  const slotMinutes = pick([10, 15, 20, 30]);
  const windows = opts.tight
    ? [{ start: `${DAY}T09:00`, end: `${DAY}T11:00` }]
    : [
        { start: `${DAY}T09:00`, end: `${DAY}T12:00` },
        { start: `${DAY}T13:00`, end: `${DAY}T18:00` },
      ];
  const areas = r() < 0.15 ? [] : [area(1, '본관 4층 창고', '본관', '4', Math.floor(r() * 4)), ...(r() < 0.5 ? [area(2, '별관 3층 회의실', '별관', '3', 1 + Math.floor(r() * 3))] : [])];
  const resources = [
    elevator(1, '본관', 1 + Math.floor(r() * 4), r() < 0.5 ? [{ start: `${DAY}T11:00`, end: `${DAY}T12:00`, capacity: Math.floor(r() * 2) }] : []),
    elevator(2, '별관', 1 + Math.floor(r() * 3)),
  ];
  return { project: project({ slotMinutes, windows }), employees: list, areas, resources, emptySeats: [] };
}

describe('계산기 성질(무작위 배치표)', () => {
  it('어떤 배치표든 결과는 좌석 점유·시간 조건·수용 한도를 지키고, 막힌 이동에는 원인이 있다', () => {
    for (let seed = 1; seed <= 40; seed++) {
      const d = randomInstance(seed, 20 + (seed % 5) * 15, { tight: seed % 4 === 0 });
      const g = generatePlan(d, { maxIterations: 15 });
      const v = checkPlan(g.items, d);
      assert.deepEqual(v, [], `seed ${seed}: ${JSON.stringify(v.slice(0, 3))}`);
      for (const it of g.items) {
        if (it.mode === 'blocked') {
          assert.ok(it.reason && it.reasonCode, `seed ${seed}: 원인 없는 막힘`);
        }
      }
      for (const c of g.cycles) assert.ok(c.blocked || c.stagedId !== null, `seed ${seed}: 풀리지 않은 순환`);
      assert.equal(g.metrics.staged, g.items.filter((i) => i.mode === 'staged').length);
    }
  });

  it('무작위 진행 상황에서 지연 재조정을 해도 제약을 지키고, 영향 없는 일정은 그대로다', () => {
    for (let seed = 100; seed < 120; seed++) {
      const d = randomInstance(seed, 40);
      const base = asPlan(1, generatePlan(d, { maxIterations: 10 }));
      const slots = buildSlots(d.project.settings);
      const r = rng(seed);
      const now = slots[Math.floor(slots.length * (0.15 + r() * 0.3))].start + 60_000;
      // 예정 시각이 지난 작업은 대부분 진행된 것으로
      const progress = new Map<number, Progress>();
      for (const it of base.items) {
        if (it.mode === 'blocked') continue;
        const p: Progress = { employeeId: it.employeeId, vacatedAt: null, vacatedBy: null, movedInAt: null, movedInBy: null };
        if (it.vacateEnd !== null && it.vacateEnd <= now && r() < 0.85) p.vacatedAt = it.vacateStart! + 60_000;
        if (it.kind !== 'leave' && it.moveInEnd !== null && it.moveInEnd <= now && (p.vacatedAt || it.kind === 'new') && r() < 0.85)
          p.movedInAt = it.moveInStart! + 120_000;
        progress.set(it.employeeId, p);
      }
      // 진행 기록의 논리 정합성(새 좌석 사용자가 비우기 전 반입 금지)을 맞춘다
      let changed = true;
      while (changed) {
        changed = false;
        for (const it of base.items) {
          const p = progress.get(it.employeeId);
          if (!p?.movedInAt || !it.blockerId) continue;
          const bp = progress.get(it.blockerId);
          if (!bp || (bp.vacatedAt === null && bp.movedInAt === null)) {
            p.movedInAt = null;
            if (it.mode === 'direct') p.vacatedAt = null;
            changed = true;
          }
        }
        for (const it of base.items) {
          const p = progress.get(it.employeeId);
          if (!p || it.mode !== 'direct' || it.kind !== 'move' || p.vacatedAt === null || !it.blockerId) continue;
          const bp = progress.get(it.blockerId);
          if (!bp || (bp.vacatedAt === null && bp.movedInAt === null)) {
            p.vacatedAt = null;
            changed = true;
          }
        }
      }
      const snap = computeLive({ now, settings: d.project.settings, plan: base, progress, areas: d.areas, resources: d.resources });
      const delays = snap.delays.map((x) => ({ employeeId: x.employeeId, minutes: 20 }));
      if (!delays.length) continue;
      const g = generatePlan(d, { live: { now, basePlan: base, progress, delays }, maxIterations: 10 });
      const v = checkPlan(g.items, d, progress);
      assert.deepEqual(v, [], `seed ${seed}: ${JSON.stringify(v.slice(0, 3))}`);
      const affected = new Set(g.affectedIds);
      for (const it of g.items) {
        const b = base.items.find((x) => x.employeeId === it.employeeId)!;
        if (affected.has(it.employeeId) || b.mode === 'blocked') continue;
        assert.equal(it.vacateStart, b.vacateStart, `seed ${seed}: 영향 없는 직원 ${it.employeeId} 비움 변경`);
        assert.equal(it.moveInStart, b.moveInStart, `seed ${seed}: 영향 없는 직원 ${it.employeeId} 반입 변경`);
      }
      // 새로 잡힌 작업은 현재 시각 이후
      for (const id of affected) {
        const it = g.items.find((x) => x.employeeId === id)!;
        const b = base.items.find((x) => x.employeeId === id)!;
        if (it.mode === 'blocked') continue;
        if (it.moveInStart !== null && it.moveInStart !== b.moveInStart) assert.ok(it.moveInStart >= now - 60_000);
      }
    }
  });

  it('수백 명 배치표: 실제와 비슷한 구성이면 모두 배정하고 순환마다 한 명만 적치한다', () => {
    for (const [n, seed] of [
      [300, 1],
      [600, 2],
    ]) {
      const employees: Employee[] = sampleEmployees(n, { seed }).map((e, i) => ({ ...e, id: i + 1, token: `t${i}` }));
      const d: PlanningData = {
        project: project({ windows: [{ start: `${DAY}T09:00`, end: `${DAY}T12:00` }, { start: `${DAY}T13:00`, end: `${DAY}T18:00` }] }),
        employees,
        areas: sampleAreas().map((a, i) => ({ ...a, id: i + 1 })),
        resources: sampleResources(DAY).map((r, i) => ({ ...r, id: i + 1 })),
        emptySeats: [],
      };
      const t0 = Date.now();
      const g = generatePlan(d);
      const ms = Date.now() - t0;
      assert.deepEqual(checkPlan(g.items, d), []);
      assert.ok(ms < 15000, `${n}명 ${ms}ms`);
      const blocked = g.items.filter((i) => i.mode === 'blocked');
      // 막힌 경우는 본인의 시간 조건 때문인 경우뿐이어야 한다
      for (const it of blocked) assert.ok(['NO_TIME', 'WINDOW_MISSED', 'CASCADE'].includes(it.reasonCode!), `${n}명: ${it.reasonCode} ${it.reason}`);
      assert.ok(blocked.length <= n * 0.02, `${n}명: 막힘 ${blocked.length}`);
      assert.ok(g.cycles.length > 0);
      assert.ok(g.cycles.every((c) => !c.blocked));
      assert.ok(g.metrics.staged <= g.cycles.length + 2, `${n}명: 적치 ${g.metrics.staged}, 순환 ${g.cycles.length}`);
      // 순환 k명이면 적치 대기는 k개 시간대가 최소
      const longest = Math.max(...g.cycles.map((c) => c.memberIds.length));
      assert.ok(g.metrics.maxWaitMinutes <= longest * 15, `${n}명: 최대 대기 ${g.metrics.maxWaitMinutes}분`);
    }
  });
});
