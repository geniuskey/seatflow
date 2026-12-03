import assert from 'node:assert/strict';
import { beforeEach, describe, it } from 'node:test';
import { computeLive } from '../shared/live.ts';
import { checkPlan, diffPlans, generatePlan } from '../shared/planning.ts';
import type { Employee, Plan, Progress } from '../shared/types.ts';
import { area, asPlan, at, data, DAY, elevator, emp, project, resetIds } from './helpers.ts';

function prog(entries: [Employee, Partial<Progress>][]): Map<number, Progress> {
  return new Map(
    entries.map(([e, p]) => [e.id, { employeeId: e.id, vacatedAt: null, vacatedBy: null, movedInAt: null, movedInBy: null, ...p }]),
  );
}

function live(d: ReturnType<typeof data>, plan: Plan, progress: Map<number, Progress>, now: number) {
  return computeLive({ now, settings: d.project.settings, plan, progress, areas: d.areas, resources: d.resources });
}

describe('이사 당일 상태', () => {
  beforeEach(resetIds);

  it('A가 B 자리로, B가 빈자리로: B 비움 확인 전 A 대기, 확인 후 이동 가능(B의 새 자리 완료는 기다리지 않음)', () => {
    const A = emp('A', 'H|3|A|1', 'H|3|A|2');
    const B = emp('B', 'H|3|A|2', 'H|3|A|9');
    const d = data([A, B]);
    const plan = asPlan(1, generatePlan(d));
    const le = (s: ReturnType<typeof live>, e: Employee) => s.employees.find((x) => x.employeeId === e.id)!;

    let s = live(d, plan, prog([]), at('09:05'));
    assert.equal(le(s, B).status, 'ready');
    assert.equal(le(s, A).status, 'scheduled');

    // A의 예정 시각(09:15)이 지났지만 B 비움 확인 없음 → A 대기, B 지연
    s = live(d, plan, prog([]), at('09:16'));
    assert.equal(le(s, A).status, 'waiting');
    assert.equal(le(s, A).waitReason, 'seat');
    assert.equal(le(s, A).waitingForId, B.id);
    assert.equal(le(s, A).rootCauseId, B.id);
    assert.equal(le(s, B).status, 'delayed');
    assert.equal(s.delays.length, 1);
    assert.deepEqual(s.delays[0].affectedIds, [A.id]);
    assert.equal(s.delays[0].causeSeat?.number, '2');

    // B가 기존 자리 비움만 표시 → A 이동 가능, B는 이동 중
    s = live(d, plan, prog([[B, { vacatedAt: at('09:17') }]]), at('09:18'));
    assert.equal(le(s, A).status, 'ready');
    assert.equal(le(s, B).status, 'in_progress');
    assert.equal(s.counts.delayed, 0);

    // 좌석이 늦게 비워졌으면 A는 비워진 뒤 한 시간대 동안은 지연이 아님
    s = live(d, plan, prog([[B, { vacatedAt: at('09:40') }]]), at('09:50'));
    assert.equal(le(s, A).status, 'ready');
    s = live(d, plan, prog([[B, { vacatedAt: at('09:40') }]]), at('09:56'));
    assert.equal(le(s, A).status, 'delayed');

    // A 완료
    s = live(d, plan, prog([[B, { vacatedAt: at('09:17') }], [A, { movedInAt: at('09:20') }]]), at('09:21'));
    assert.equal(le(s, A).status, 'done');
    assert.equal(le(s, A).vacatedAt, at('09:20')); // 새 자리 완료는 기존 자리 비움을 포함
  });

  it('현장 수용 한도: 엘리베이터가 가득 차면 이동 가능 대신 대기', () => {
    const P = emp('P', 'H|3|A|1', 'H|7|A|1');
    const Q = emp('Q', 'H|3|A|2', 'H|7|A|2');
    const R = emp('R', 'H|3|A|3', 'H|7|A|3');
    const d = data([P, Q, R], { resources: [elevator(1, 'H', 2)] });
    const plan = asPlan(1, generatePlan(d));
    // 계획상 09:00에 둘, 09:15에 하나
    const first = plan.items.filter((i) => i.vacateStart === at('09:00')).map((i) => i.employeeId);
    assert.equal(first.length, 2);
    const late = [P, Q, R].find((e) => !first.includes(e.id))!;
    const early = [P, Q, R].filter((e) => first.includes(e.id));
    // 09:20: 앞 시간대 두 명이 09:14에 출발해 아직 이동 중(엘리베이터 2대 사용) → 세 번째는 대기
    const p = prog(early.map((e) => [e, { vacatedAt: at('09:14') }]));
    let s = live(d, plan, p, at('09:20'));
    const lr = s.employees.find((x) => x.employeeId === late.id)!;
    assert.equal(lr.status, 'waiting');
    assert.equal(lr.waitReason, 'capacity');
    assert.equal(lr.capacityName, 'H 엘리베이터');
    // 한 명이 새 자리 도착 → 여유가 생겨 이동 가능
    p.set(early[0].id, { ...p.get(early[0].id)!, movedInAt: at('09:21') });
    s = live(d, plan, p, at('09:22'));
    assert.equal(s.employees.find((x) => x.employeeId === late.id)!.status, 'ready');
  });

  it('임시 적치 흐름: 반입 후 적치 중, 반출 시각에 좌석이 비어 있으면 이동 가능', () => {
    const X = emp('갑', 'H|3|A|1', 'H|3|A|2');
    const Y = emp('을', 'H|3|A|2', 'H|3|A|1');
    const d = data([X, Y], { areas: [area(1, '창고', 'H', '3', 1)] });
    const plan = asPlan(1, generatePlan(d));
    const st = plan.items.find((i) => i.mode === 'staged')!;
    const other = plan.items.find((i) => i.mode === 'direct')!;
    const stagedEmp = [X, Y].find((e) => e.id === st.employeeId)!;
    const otherEmp = [X, Y].find((e) => e.id === other.employeeId)!;
    let s = live(d, plan, prog([[stagedEmp, { vacatedAt: at('09:05') }]]), at('09:16'));
    const le = (e: Employee) => s.employees.find((x) => x.employeeId === e.id)!;
    assert.equal(le(stagedEmp).status, 'staged');
    assert.equal(le(otherEmp).status, 'ready');
    assert.equal(s.stagingUse[0].inUse, 1);
    s = live(d, plan, prog([[stagedEmp, { vacatedAt: at('09:05') }]]), at('09:31'));
    assert.equal(le(stagedEmp).status, 'waiting'); // 상대가 아직 비우지 않음
    s = live(d, plan, prog([[stagedEmp, { vacatedAt: at('09:05') }], [otherEmp, { vacatedAt: at('09:20') }]]), at('09:31'));
    assert.equal(le(stagedEmp).status, 'ready');
  });

  it('한 직원이 20분 지연: 막힌 자리·영향 직원·변경 일정을 확인하고 독립 이동은 그대로', () => {
    // 사슬: A → B 자리, B → C 자리, C → 빈자리.  독립: I1, I2
    const C = emp('C', 'H|3|A|3', 'H|3|A|9');
    const B = emp('B', 'H|3|A|2', 'H|3|A|3');
    const A = emp('A', 'H|3|A|1', 'H|3|A|2');
    const I1 = emp('I1', 'H|4|A|1', 'H|4|A|5');
    const I2 = emp('I2', 'H|4|A|2', 'H|4|A|6', { mandatoryText: '09:30~09:45' });
    const d = data([A, B, C, I1, I2]);
    const plan = asPlan(1, generatePlan(d));
    const time = (e: Employee) => plan.items.find((i) => i.employeeId === e.id)!.moveInStart;
    assert.equal(time(C), at('09:00'));
    assert.equal(time(B), at('09:15'));
    assert.equal(time(A), at('09:30'));

    // C는 09:00에 끝, B가 09:15 시간대에 자리를 비우지 않음 → 09:31 현재
    const progress = prog([
      [C, { vacatedAt: at('09:05'), movedInAt: at('09:10') }],
      [I1, { vacatedAt: at('09:02'), movedInAt: at('09:08') }],
    ]);
    const now = at('09:31');
    const s = live(d, plan, progress, now);
    const le = (e: Employee) => s.employees.find((x) => x.employeeId === e.id)!;
    assert.equal(le(B).status, 'delayed');
    assert.equal(le(A).status, 'waiting');
    assert.equal(le(A).rootCauseId, B.id);
    assert.equal(le(I2).status, 'ready'); // 독립 이동은 예정대로
    assert.equal(s.delays.length, 1);
    assert.equal(s.delays[0].employeeId, B.id);
    assert.deepEqual(s.delays[0].causeSeat, { building: 'H', floor: '3', zone: 'A', number: '2' });
    assert.deepEqual(s.delays[0].affectedIds, [A.id]);

    // 20분 지연 반영 재조정
    const g = generatePlan(d, { live: { now, basePlan: plan, progress, delays: [{ employeeId: B.id, minutes: 20 }] } });
    assert.deepEqual(new Set(g.affectedIds), new Set([A.id, B.id]));
    const next = { ...plan, id: 2, items: g.items };
    assert.deepEqual(checkPlan(g.items, d, progress), []);
    const changes = diffPlans(plan, next);
    assert.deepEqual(new Set(changes.map((c) => c.employeeId)), new Set([A.id, B.id]));
    const ni = (e: Employee) => g.items.find((i) => i.employeeId === e.id)!;
    assert.equal(ni(B).vacateStart, at('10:00')); // 09:31 + 20분 → 09:51 이후 첫 시간대
    assert.equal(ni(A).moveInStart, at('10:15'));
    // 완료·독립 일정은 유지
    assert.equal(ni(C).moveInStart, time(C));
    assert.equal(ni(I1).moveInStart, time(I1));
    assert.equal(ni(I2).moveInStart, time(I2));

    // 확정 후 A의 상태: 새 일정 기준 '예정'
    const s2 = live(d, { ...next, version: 2 }, progress, at('09:40'));
    assert.equal(s2.employees.find((x) => x.employeeId === A.id)!.status, 'scheduled');
    assert.equal(s2.employees.find((x) => x.employeeId === B.id)!.status, 'scheduled');
  });

  it('지연 재조정은 적치 중인 직원의 반입만 다시 잡고, 이동 중인 직원은 건드리지 않는다', () => {
    const X = emp('갑', 'H|3|A|1', 'H|3|A|2');
    const Y = emp('을', 'H|3|A|2', 'H|3|A|3');
    const Z = emp('병', 'H|3|A|3', 'H|3|A|1');
    const d = data([X, Y, Z], { areas: [area(1, '창고', 'H', '3', 1)] });
    const plan = asPlan(1, generatePlan(d));
    const st = plan.items.find((i) => i.mode === 'staged')!;
    const order = plan.items.filter((i) => i.mode === 'direct').sort((a, b) => a.vacateStart! - b.vacateStart!);
    const [first, second] = order.map((i) => [X, Y, Z].find((e) => e.id === i.employeeId)!);
    const stagedEmp = [X, Y, Z].find((e) => e.id === st.employeeId)!;
    // 적치 반입 완료, 첫 번째 직접 이동은 출발했지만 도착 전, 두 번째가 지연
    const progress = prog([
      [stagedEmp, { vacatedAt: at('09:05') }],
      [first, { vacatedAt: at('09:20') }],
    ]);
    const now = at('09:46');
    const s = live(d, plan, progress, now);
    assert.equal(s.employees.find((x) => x.employeeId === second.id)!.status, 'delayed');
    assert.deepEqual(s.delays[0].affectedIds, [stagedEmp.id]);
    const g = generatePlan(d, { live: { now, basePlan: plan, progress, delays: [{ employeeId: second.id, minutes: 20 }] } });
    assert.deepEqual(checkPlan(g.items, d, progress), []);
    const ni = (e: Employee) => g.items.find((i) => i.employeeId === e.id)!;
    assert.equal(ni(first).moveInStart, plan.items.find((i) => i.employeeId === first.id)!.moveInStart);
    assert.equal(ni(stagedEmp).vacateStart, st.vacateStart);
    assert.ok(ni(stagedEmp).moveInStart! > ni(second).vacateStart!);
    assert.equal(ni(second).vacateStart, at('10:15'));
    assert.equal(ni(stagedEmp).stagingAreaId, 1);
  });

  it('이사 가능 시간이 아니면 이동 가능 대신 대기', () => {
    const A = emp('A', 'H|3|A|1', 'H|3|A|2', { mandatoryText: '09:45~10:00' });
    const d = data([A], {
      project: project({ graceMinutes: 30, windows: [{ start: `${DAY}T09:00`, end: `${DAY}T10:00` }, { start: `${DAY}T13:00`, end: `${DAY}T14:00` }] }),
    });
    const plan = asPlan(1, generatePlan(d));
    assert.equal(plan.items[0].moveInStart, at('09:45'));
    assert.equal(live(d, plan, prog([]), at('08:00')).employees[0].status, 'scheduled');
    const s = live(d, plan, prog([]), at('10:05'));
    assert.equal(s.inWindow, false);
    assert.equal(s.employees[0].status, 'waiting');
    assert.equal(s.employees[0].waitReason, 'window');
    assert.equal(live(d, plan, prog([]), at('10:31')).employees[0].status, 'delayed');
  });
});
