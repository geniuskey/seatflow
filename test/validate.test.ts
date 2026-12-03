import assert from 'node:assert/strict';
import { beforeEach, describe, it } from 'node:test';
import { parseIntervals } from '../shared/time.ts';
import { validateEmployees } from '../shared/validate.ts';
import { at, DAY, emp, resetIds, settings, TZ } from './helpers.ts';

const ctx = { timezone: TZ, windows: settings().windows, emptySeats: [] };

describe('배치표 검증', () => {
  beforeEach(resetIds);

  it('구분을 좌석 정보로 판단한다', () => {
    const list = [
      emp('이동', 'A|3|X|1', 'A|4|X|1'),
      emp('신규', null, 'A|4|X|2'),
      emp('비움', 'A|3|X|3', null),
      emp('유지', 'A|3|X|4', 'A|3|X|4'),
      emp('유지2', 'A|3|X|5', null, { kindInput: '유지' }),
    ];
    const r = validateEmployees(list, ctx);
    assert.equal(r.errorCount, 0, JSON.stringify(r.issues));
    assert.deepEqual(
      r.prepared.map((p) => p.kind),
      ['move', 'new', 'leave', 'stay', 'stay'],
    );
  });

  it('직원 중복, 필수 정보 누락, 좌석 중복, 유지 직원 좌석 배정을 행과 함께 표시한다', () => {
    const list = [
      emp('가', 'A|3|X|1', 'A|4|X|1', { empNo: 'S1' }),
      emp('나', 'A|3|X|2', 'A|4|X|1', { empNo: 'S1' }), // 사번 중복 + 새 좌석 중복
      emp('', 'A|3|X|3', 'A|4|X|3'), // 이름 누락
      emp('라', 'A|3||4', 'A|4|X|4'), // 구역 누락
      emp('마', 'A|3|X|5', 'A|3|X|5'), // 유지
      emp('바', 'A|3|X|6', 'A|3|X|5'), // 유지 직원 좌석
      emp('사', 'A|3|X|6', 'A|4|X|7'), // 현재 좌석 중복
      emp('아', null, null), // 좌석 없음
    ];
    const r = validateEmployees(list, ctx);
    const codes = r.issues.map((i) => i.code).sort();
    for (const c of ['DUP_EMP_NO', 'DUP_NEW_SEAT', 'MISSING_NAME', 'SEAT_PARTIAL', 'STAY_SEAT_TAKEN', 'DUP_CUR_SEAT', 'NO_SEAT'])
      assert.ok((codes as string[]).includes(c), `${c} 누락: ${codes}`);
    const dup = r.issues.find((i) => i.code === 'DUP_EMP_NO')!;
    assert.deepEqual(dup.rowNos, [list[0].rowNo, list[1].rowNo]);
    const stay = r.issues.find((i) => i.code === 'STAY_SEAT_TAKEN')!;
    assert.match(stay.message, /이동하지 않는 마/);
    assert.ok(r.issues.every((i) => i.message.length > 0));
  });

  it('구분과 좌석이 맞지 않으면 오류', () => {
    const r = validateEmployees(
      [emp('a', 'A|3|X|1', null, { kindInput: '이동' }), emp('b', 'A|3|X|2', 'A|3|X|9', { kindInput: '신규' }), emp('c', 'A|3|X|3', 'A|4|X|1', { kindInput: '뭐지' })],
      ctx,
    );
    assert.deepEqual(
      r.issues.map((i) => i.code),
      ['KIND_MISMATCH', 'KIND_MISMATCH', 'KIND_INVALID'],
    );
  });

  it('빈 좌석 목록과 대조한다', () => {
    const r = validateEmployees([emp('a', 'A|3|X|1', 'A|4|X|1'), emp('b', 'A|3|X|2', 'A|4|X|2')], {
      ...ctx,
      emptySeats: [
        { building: 'A', floor: '4F', zone: 'x', number: '1' },
        { building: 'A', floor: '3', zone: 'X', number: '2' },
      ],
    });
    const codes = r.issues.map((i) => i.code);
    assert.ok(codes.includes('EMPTY_SEAT_OCCUPIED'));
    assert.ok(codes.includes('TARGET_NOT_REGISTERED')); // A 4 X 2
    assert.equal(codes.filter((c) => c === 'TARGET_NOT_REGISTERED').length, 1); // '4F'와 '4'는 같은 층
  });

  it('시간 조건을 해석한다', () => {
    const r = parseIntervals(`${DAY} 10:00~11:00, 12:00-13:00; 2026-12-12 23:00~2026-12-13 01:00`, TZ, settings().windows);
    assert.deepEqual(r.errors, []);
    assert.deepEqual(r.intervals, [
      { start: at('10:00'), end: at('11:00') },
      { start: at('12:00'), end: at('13:00') },
      { start: at('23:00'), end: at('01:00', '2026-12-13') },
    ]);
    const bad = parseIntervals('내일 오전', TZ, settings().windows);
    assert.equal(bad.errors.length, 1);
    const r2 = validateEmployees([emp('a', 'A|3|X|1', 'A|4|X|1', { unavailableText: '25시' })], ctx);
    assert.equal(r2.issues[0].code, 'BAD_TIME');
  });
});
