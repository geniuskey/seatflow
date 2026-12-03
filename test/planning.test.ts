import assert from 'node:assert/strict';
import { beforeEach, describe, it } from 'node:test';
import { checkPlan, generatePlan, type PlanningData } from '../shared/planning.ts';
import { buildSlots } from '../shared/slots.ts';
import type { Employee, PlanItem } from '../shared/types.ts';
import { area, at, byName, data, DAY, elevator, emp, project, resetIds } from './helpers.ts';

function plan(d: PlanningData, opts = {}) {
  const g = generatePlan(d, opts);
  const v = checkPlan(g.items, d);
  assert.deepEqual(v, [], `제약 위반: ${JSON.stringify(v, null, 1)}`);
  return g;
}
function item(g: { items: PlanItem[] }, e: Employee): PlanItem {
  return g.items.find((i) => i.employeeId === e.id)!;
}

describe('이동 계획', () => {
  beforeEach(resetIds);

  it('A가 B 자리로, B가 빈자리로: B가 먼저 비우고 A가 다음 시간대에 들어간다', () => {
    const list = [emp('A', 'H|3|A|1', 'H|3|A|2'), emp('B', 'H|3|A|2', 'H|3|A|9')];
    const g = plan(data(list));
    const a = item(g, byName(list, 'A'));
    const b = item(g, byName(list, 'B'));
    assert.equal(b.mode, 'direct');
    assert.equal(b.vacateStart, at('09:00'));
    assert.equal(a.moveInStart, at('09:15'));
    assert.equal(a.blockerId, b.employeeId);
    assert.equal(g.metrics.staged, 0);
    assert.equal(g.metrics.endAt, at('09:30'));
  });

  it('서로 의존하지 않는 이동은 같은 시간대에 동시에 배정한다', () => {
    const list = Array.from({ length: 6 }, (_, i) => emp(`P${i}`, `H|3|A|${i}`, `H|4|B|${i}`));
    const g = plan(data(list));
    assert.ok(g.items.every((i) => i.vacateStart === at('09:00')));
  });

  it('세 사람이 서로의 자리를 기다리면 한 명만 임시 적치하고 전체 순서를 만든다', () => {
    const list = [emp('갑', 'H|3|A|1', 'H|3|A|2'), emp('을', 'H|3|A|2', 'H|3|A|3'), emp('병', 'H|3|A|3', 'H|3|A|1')];
    const d = data(list, { areas: [area(7, '3층 창고', 'H', '3', 1)] });
    const g = plan(d);
    assert.equal(g.cycles.length, 1);
    const c = g.cycles[0];
    assert.equal(c.blocked, false);
    assert.equal(c.memberIds.length, 3);
    assert.ok(c.stagedId);
    assert.equal(c.stagingAreaId, 7);
    assert.equal(g.metrics.staged, 1);
    assert.equal(g.metrics.blocked, 0);
    const staged = g.items.find((i) => i.mode === 'staged')!;
    assert.equal(staged.stagingAreaId, 7);
    // 순환 3명 → 적치 반입, 두 명 직접 이동, 적치 반출: 4개 시간대
    assert.equal(g.metrics.endAt, at('10:00'));
    assert.equal(staged.vacateStart, at('09:00'));
    assert.equal(staged.moveInStart, at('09:45'));
    assert.equal(g.metrics.maxWaitMinutes, 45);
  });

  it('사용 가능한 적치 공간이 없으면 순환 구성원과 원인을 표시한다', () => {
    const list = [emp('갑', 'H|3|A|1', 'H|3|A|2'), emp('을', 'H|3|A|2', 'H|3|A|3'), emp('병', 'H|3|A|3', 'H|3|A|1'), emp('정', 'H|5|A|1', 'H|5|A|2')];
    const g = plan(data(list));
    assert.equal(g.cycles.length, 1);
    assert.equal(g.cycles[0].blocked, true);
    assert.match(g.cycles[0].reason!, /갑|을|병/);
    assert.match(g.cycles[0].reason!, /임시 적치 공간이 없습니다/);
    for (const n of ['갑', '을', '병']) {
      const it = item(g, byName(list, n));
      assert.equal(it.mode, 'blocked');
      assert.equal(it.reasonCode, 'CYCLE_NO_STAGING');
    }
    assert.equal(item(g, byName(list, '정')).mode, 'direct');

    // 수용 0인 공간만 있는 경우
    const g2 = plan(data(list, { areas: [area(1, '창고', 'H', '3', 0)] }));
    assert.match(g2.cycles[0].reason!, /수용 인원이 모두 0/);
  });

  it('엘리베이터 시간대별 한도와 적치 공간 점유 한도를 넘지 않는다', () => {
    // 층을 바꾸는 독립 이동 10건 + 2인 맞교환 3쌍
    const list: Employee[] = [];
    for (let i = 0; i < 10; i++) list.push(emp(`층이동${i}`, `H|3|A|${i}`, `H|7|A|${i}`));
    for (let k = 0; k < 3; k++) {
      list.push(emp(`교환${k}a`, `H|5|S|${k}a`, `H|5|S|${k}b`));
      list.push(emp(`교환${k}b`, `H|5|S|${k}b`, `H|5|S|${k}a`));
    }
    const d = data(list, {
      areas: [area(1, '5층 적치', 'H', '5', 1)],
      resources: [elevator(1, 'H', 2, [{ start: `${DAY}T09:00`, end: `${DAY}T09:30`, capacity: 1 }])],
    });
    const g = plan(d);
    assert.equal(g.metrics.blocked, 0);
    assert.equal(g.metrics.staged, 3);
    const slots = buildSlots(d.project.settings);
    const perSlot = slots.map((s) => g.items.filter((i) => i.kind === 'move' && i.mode === 'direct' && i.from!.floor !== i.to!.floor && i.vacateStart === s.start).length);
    assert.ok(perSlot[0] <= 1 && perSlot[1] <= 1, `09:00~09:30 한도 1: ${perSlot}`);
    assert.ok(perSlot.every((n) => n <= 2));
    // 적치 공간 1명 → 맞교환 세 쌍의 적치 구간이 겹치지 않음
    const st = g.items.filter((i) => i.mode === 'staged').sort((a, b) => a.vacateStart! - b.vacateStart!);
    for (let k = 1; k < st.length; k++) assert.ok(st[k].vacateStart! > st[k - 1].moveInStart!, '적치 구간 겹침');
  });

  it('이동 불가 시간과 지정 이동 시간을 지킨다', () => {
    const list = [
      emp('A', 'H|3|A|1', 'H|3|A|2', { mandatoryText: '10:00~10:30' }),
      emp('B', 'H|3|A|2', 'H|3|A|9', { unavailableText: '09:00~09:30' }),
      emp('C', 'H|3|A|3', 'H|3|A|8', { mandatoryText: `${DAY} 11:00~11:15` }),
    ];
    const g = plan(data(list));
    assert.equal(item(g, list[1]).vacateStart, at('09:30'));
    assert.equal(item(g, list[0]).moveInStart, at('10:00'));
    assert.equal(item(g, list[2]).moveInStart, at('11:00'));
  });

  it('지정 시간을 지킬 수 없으면 막힌 이동과 원인을 보여준다', () => {
    const list = [
      emp('A', 'H|3|A|1', 'H|3|A|2', { mandatoryText: '09:00~09:15' }),
      emp('B', 'H|3|A|2', 'H|3|A|9'),
      emp('Z', 'H|3|A|5', 'H|3|A|1'), // A 자리로 들어올 사람 → 연쇄로 막힘
    ];
    const g = plan(data(list));
    const a = item(g, list[0]);
    assert.equal(a.mode, 'blocked');
    assert.equal(a.reasonCode, 'WINDOW_MISSED');
    assert.match(a.reason!, /09:15부터 비지만/);
    assert.equal(a.rootId, list[1].id);
    const z = item(g, list[2]);
    assert.equal(z.mode, 'blocked');
    assert.equal(z.reasonCode, 'CASCADE');
    assert.equal(item(g, list[1]).mode, 'direct');
  });

  it('긴 사슬이 이사 가능 시간을 넘기면 임시 적치를 추가해 끝낸다(가능한 최소 인원)', () => {
    // 12명 사슬, 시간대 8개
    const list: Employee[] = [];
    for (let i = 0; i < 12; i++) list.push(emp(`C${i}`, `H|3|A|${i}`, `H|3|A|${i + 1}`));
    const d = data(list, { project: project({ windows: [{ start: `${DAY}T09:00`, end: `${DAY}T11:00` }] }), areas: [area(1, '창고', 'H', '3', 2)] });
    const g = plan(d);
    assert.equal(g.metrics.blocked, 0);
    assert.equal(g.metrics.staged, 1);
    assert.ok(g.metrics.endAt! <= at('11:00'));

    // 적치 공간이 없으면 시간이 모자라 막힌 원인을 보여준다
    const g2 = plan({ ...d, areas: [] });
    assert.ok(g2.metrics.blocked > 0);
    const b = g2.items.find((i) => i.mode === 'blocked' && i.reasonCode !== 'CASCADE')!;
    assert.match(b.reasonCode!, /OUT_OF_TIME|WINDOW_MISSED/);
  });

  it('사슬 중간의 임시 적치는 뒤따르는 이동을 늦춰 적치 대기 시간을 줄인다(종료 시각은 그대로)', () => {
    // U는 11:00~12:00에만 이동 가능. X(적치 지정)는 U의 자리로, D1은 X의 자리로, D2는 D1의 자리로
    const u = emp('U', 'H|3|A|1', 'H|3|A|9', { mandatoryText: '11:00~12:00' });
    const x = emp('X', 'H|3|A|2', 'H|3|A|1', { stagingPref: 'force' });
    const d1 = emp('D1', 'H|3|A|3', 'H|3|A|2');
    const d2 = emp('D2', 'H|3|A|4', 'H|3|A|3');
    const d = data([u, x, d1, d2], { project: project({ windows: [{ start: `${DAY}T09:00`, end: `${DAY}T12:00` }] }), areas: [area(1, '창고', 'H', '3', 2)] });
    const g = plan(d);
    assert.equal(item(g, x).mode, 'staged');
    assert.equal(item(g, x).moveInStart, at('11:15'));
    // 09:00에 적치하고 11:15까지 기다리는 대신, 10:45 적치 → D1 11:00 → D2 11:15
    assert.equal(item(g, x).vacateStart, at('10:45'));
    assert.equal(item(g, d1).moveInStart, at('11:00'));
    assert.equal(item(g, d2).moveInStart, at('11:15'));
    assert.equal(g.metrics.maxWaitMinutes, 30);
    assert.equal(g.metrics.endAt, at('11:30'));
  });

  it('두 번 옮기는 사람을 줄이는 것이 종료 시각보다 우선한다', () => {
    // 시간이 충분하면 긴 사슬도 적치 없이 순서대로
    const list: Employee[] = [];
    for (let i = 0; i < 10; i++) list.push(emp(`C${i}`, `H|3|A|${i}`, `H|3|A|${i + 1}`));
    const g = plan(data(list, { areas: [area(1, '창고', 'H', '3', 5)] }));
    assert.equal(g.metrics.staged, 0);
    assert.equal(g.metrics.endAt, at('11:30'));
  });

  it('고정한 일정을 유지하고 나머지를 다시 계산한다', () => {
    const list = [emp('A', 'H|3|A|1', 'H|3|A|2'), emp('B', 'H|3|A|2', 'H|3|A|9'), emp('C', 'H|3|A|3', 'H|3|A|7')];
    const d = data(list);
    const g = plan(d);
    const pinC = { ...item(g, list[2]), vacateStart: at('13:00'), vacateEnd: at('13:15'), moveInStart: at('13:00'), moveInEnd: at('13:15'), pinned: true };
    const g2 = plan(d, { pins: [pinC] });
    assert.equal(item(g2, list[2]).moveInStart, at('13:00'));
    assert.equal(item(g2, list[2]).pinned, true);
    assert.equal(item(g2, list[0]).moveInStart, at('09:15'));

    // 지킬 수 없는 고정: A를 09:00에 고정 → B가 그 전에 비울 수 없음
    const pinA = { ...item(g, list[0]), vacateStart: at('09:00'), vacateEnd: at('09:15'), moveInStart: at('09:00'), moveInEnd: at('09:15'), pinned: true };
    const g3 = plan(d, { pins: [pinA] });
    const a3 = item(g3, list[0]);
    assert.equal(a3.mode, 'blocked');
    assert.equal(a3.reasonCode, 'PIN_CONFLICT');
    assert.match(a3.reason!, /B/);
  });

  it('임시 적치 불가·지정 설정을 반영한다', () => {
    const list = [emp('갑', 'H|3|A|1', 'H|3|A|2', { stagingPref: 'forbid' }), emp('을', 'H|3|A|2', 'H|3|A|1', { stagingPref: 'forbid' })];
    const g = plan(data(list, { areas: [area(1, '창고', 'H', '3', 3)] }));
    assert.equal(g.cycles[0].blocked, true);
    assert.match(g.cycles[0].reason!, /임시 적치 불가 2명/);
    const list2 = [emp('병', 'H|3|A|5', 'H|3|A|6', { stagingPref: 'force' })];
    const g2 = plan(data(list2, { areas: [area(1, '창고', 'H', '3', 3)] }));
    assert.equal(g2.items[0].mode, 'staged');
  });

  it('신규 입주와 비우기만 하는 직원도 순서에 넣는다', () => {
    const list = [emp('신규', null, 'H|3|A|1'), emp('퇴거', 'H|3|A|1', null)];
    const g = plan(data(list));
    assert.equal(item(g, list[1]).vacateStart, at('09:00'));
    assert.equal(item(g, list[1]).moveInStart, null);
    assert.equal(item(g, list[0]).moveInStart, at('09:15'));
    assert.equal(item(g, list[0]).vacateStart, null);
  });

  it('배치표 오류가 있으면 계획을 만들지 않는다', () => {
    const list = [emp('A', 'H|3|A|1', 'H|3|A|2'), emp('B', 'H|3|A|5', 'H|3|A|2')];
    assert.throws(() => generatePlan(data(list)), /고쳐야 할 문제가 1건/);
  });
});
