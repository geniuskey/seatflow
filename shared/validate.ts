import {
  curSeatRaw,
  KIND_LABEL,
  newSeatRaw,
  normKey,
  parseKindInput,
  SEAT_FIELD_LABEL,
  seatComplete,
  seatIsEmpty,
  seatKey,
  seatLabel,
  seatMissingFields,
} from './seats.ts';
import { floorId } from './floorplan.ts';
import { overlaps, parseIntervals, windowsToIntervals } from './time.ts';
import type { Employee, EmployeeKind, Interval, Issue, IssueCode, Seat, Severity, TimeWindow } from './types.ts';

export interface PreparedEmployee {
  emp: Employee;
  kind: EmployeeKind | null;
  cur: Seat | null;
  next: Seat | null;
  curKey: string | null;
  newKey: string | null;
  unavailable: Interval[];
  mandatory: Interval[];
}

export interface ValidationContext {
  timezone: string;
  windows: TimeWindow[];
  emptySeats: Seat[];
  /** 도면이 있는 층(floorId)과 도면 좌석(seatKey). 있으면 도면에 없는 좌석을 알려 준다 */
  plan?: { floors: Set<string>; keys: Set<string> };
}

export interface ValidationResult {
  prepared: PreparedEmployee[];
  issues: Issue[];
  errorCount: number;
  warningCount: number;
}

function issue(
  severity: Severity,
  code: IssueCode,
  message: string,
  emps: Employee[],
  field?: string,
): Issue {
  return { severity, code, message, employeeIds: emps.map((e) => e.id), rowNos: emps.map((e) => e.rowNo), field };
}

function who(e: Employee): string {
  const name = e.name.trim() || '(이름 없음)';
  return e.empNo.trim() ? `${name}(${e.empNo.trim()})` : name;
}

/** 배치표를 해석하고 계획 전에 고쳐야 할 문제를 찾는다 */
export function validateEmployees(employees: Employee[], ctx: ValidationContext): ValidationResult {
  const issues: Issue[] = [];
  const prepared: PreparedEmployee[] = [];
  const windowIvs = windowsToIntervals(ctx.windows, ctx.timezone);

  if (windowIvs.length === 0) {
    issues.push({
      severity: 'error',
      code: 'NO_WINDOWS',
      message: '이사 가능 시간이 정해지지 않았습니다. 조건 화면에서 이사 가능 시간을 추가하세요.',
      employeeIds: [],
      rowNos: [],
    });
  }

  for (const e of employees) {
    if (!e.empNo.trim()) issues.push(issue('error', 'MISSING_EMP_NO', '사번이 비어 있습니다.', [e], 'empNo'));
    if (!e.name.trim()) issues.push(issue('error', 'MISSING_NAME', `${who(e)}: 이름이 비어 있습니다.`, [e], 'name'));

    const curRaw = curSeatRaw(e);
    const newRaw = newSeatRaw(e);
    const curMissing = seatMissingFields(curRaw);
    const newMissing = seatMissingFields(newRaw);
    if (curMissing.length)
      issues.push(
        issue(
          'error',
          'SEAT_PARTIAL',
          `${who(e)}: 현재 좌석의 ${curMissing.map((f) => SEAT_FIELD_LABEL[f]).join('·')}이(가) 비어 있습니다.`,
          [e],
          'cur',
        ),
      );
    if (newMissing.length)
      issues.push(
        issue(
          'error',
          'SEAT_PARTIAL',
          `${who(e)}: 새 좌석의 ${newMissing.map((f) => SEAT_FIELD_LABEL[f]).join('·')}이(가) 비어 있습니다.`,
          [e],
          'new',
        ),
      );
    const cur = seatComplete(curRaw) ? curRaw : null;
    let next = seatComplete(newRaw) ? newRaw : null;

    let kind: EmployeeKind | null = null;
    const input = parseKindInput(e.kindInput);
    const bothEmpty = seatIsEmpty(curRaw) && seatIsEmpty(newRaw);
    if (input === null) {
      issues.push(
        issue('error', 'KIND_INVALID', `${who(e)}: 구분 '${e.kindInput}'을(를) 알 수 없습니다 (이동/신규/비움/유지).`, [e], 'kindInput'),
      );
    } else if (bothEmpty) {
      issues.push(issue('error', 'NO_SEAT', `${who(e)}: 현재 좌석과 새 좌석이 모두 비어 있습니다.`, [e], 'cur'));
    } else if (!curMissing.length && !newMissing.length) {
      const same = !!cur && !!next && seatKey(cur) === seatKey(next);
      const inferred: EmployeeKind = cur && next ? (same ? 'stay' : 'move') : cur ? 'leave' : 'new';
      if (input === undefined) kind = inferred;
      else if (input === 'stay') {
        if (!cur) issues.push(issue('error', 'KIND_MISMATCH', `${who(e)}: 구분이 '유지'인데 현재 좌석이 없습니다.`, [e], 'kindInput'));
        else if (next && !same)
          issues.push(
            issue('error', 'KIND_MISMATCH', `${who(e)}: 구분이 '유지'인데 새 좌석(${seatLabel(next)})이 현재 좌석과 다릅니다.`, [e], 'kindInput'),
          );
        else {
          kind = 'stay';
          next = cur;
        }
      } else if (input === 'move') {
        if (!cur || !next)
          issues.push(
            issue('error', 'KIND_MISMATCH', `${who(e)}: 구분이 '이동'이면 현재 좌석과 새 좌석이 모두 필요합니다.`, [e], 'kindInput'),
          );
        else if (same)
          issues.push(issue('error', 'KIND_MISMATCH', `${who(e)}: 구분이 '이동'인데 현재 좌석과 새 좌석이 같습니다.`, [e], 'kindInput'));
        else kind = 'move';
      } else if (input === 'new') {
        if (cur || !next)
          issues.push(
            issue('error', 'KIND_MISMATCH', `${who(e)}: 신규 입주는 현재 좌석 없이 새 좌석만 있어야 합니다.`, [e], 'kindInput'),
          );
        else kind = 'new';
      } else if (input === 'leave') {
        if (!cur || next)
          issues.push(
            issue('error', 'KIND_MISMATCH', `${who(e)}: 비우기만 하는 직원은 현재 좌석만 있고 새 좌석은 비워야 합니다.`, [e], 'kindInput'),
          );
        else kind = 'leave';
      }
    }

    const un = parseIntervals(e.unavailableText, ctx.timezone, ctx.windows);
    const man = parseIntervals(e.mandatoryText, ctx.timezone, ctx.windows);
    for (const msg of un.errors) issues.push(issue('error', 'BAD_TIME', `${who(e)}: 이동 불가 시간 ${msg}`, [e], 'unavailableText'));
    for (const msg of man.errors) issues.push(issue('error', 'BAD_TIME', `${who(e)}: 지정 이동 시간 ${msg}`, [e], 'mandatoryText'));
    if (windowIvs.length && man.intervals.length && !man.intervals.some((m) => windowIvs.some((w) => overlaps(m, w)))) {
      issues.push(
        issue('warning', 'TIME_OUTSIDE_WINDOWS', `${who(e)}: 지정 이동 시간이 이사 가능 시간과 겹치지 않아 배정할 수 없습니다.`, [e], 'mandatoryText'),
      );
    }
    if (e.stagingPref === 'force' && kind && kind !== 'move') {
      issues.push(
        issue('warning', 'STAGING_PREF_INVALID', `${who(e)}: ${KIND_LABEL[kind]} 직원은 임시 적치를 거칠 수 없어 '지정'을 무시합니다.`, [e], 'stagingPref'),
      );
    }

    prepared.push({
      emp: e,
      kind,
      cur,
      next,
      curKey: cur ? seatKey(cur) : null,
      newKey: next ? seatKey(next) : null,
      unavailable: un.intervals,
      mandatory: man.intervals,
    });
  }

  // 사번 중복
  const byEmpNo = groupBy(employees.filter((e) => e.empNo.trim()), (e) => normKey(e.empNo));
  for (const [, list] of byEmpNo) {
    if (list.length > 1)
      issues.push(
        issue('error', 'DUP_EMP_NO', `사번 ${list[0].empNo.trim()}이(가) ${list.length}개 행에 중복되어 있습니다: ${list.map((e) => e.name || '(이름 없음)').join(', ')}`, list, 'empNo'),
      );
  }

  // 같은 현재 좌석에 둘 이상
  const byCur = groupBy(prepared.filter((p) => p.curKey), (p) => p.curKey!);
  for (const [, list] of byCur) {
    if (list.length > 1)
      issues.push(
        issue(
          'error',
          'DUP_CUR_SEAT',
          `현재 좌석 ${seatLabel(list[0].cur)}에 ${list.length}명이 등록되어 있습니다: ${list.map((p) => who(p.emp)).join(', ')}`,
          list.map((p) => p.emp),
          'cur',
        ),
      );
  }

  // 같은 새 좌석에 둘 이상 (유지 직원 좌석은 별도 규칙)
  const movers = prepared.filter((p) => p.kind && p.kind !== 'stay' && p.newKey);
  const byNew = groupBy(movers, (p) => p.newKey!);
  for (const [, list] of byNew) {
    if (list.length > 1)
      issues.push(
        issue(
          'error',
          'DUP_NEW_SEAT',
          `새 좌석 ${seatLabel(list[0].next)}에 ${list.length}명이 배정되었습니다: ${list.map((p) => who(p.emp)).join(', ')}`,
          list.map((p) => p.emp),
          'new',
        ),
      );
  }

  // 이동하지 않는 직원의 좌석이 다른 직원의 새 좌석
  const stayBySeat = new Map(prepared.filter((p) => p.kind === 'stay' && p.curKey).map((p) => [p.curKey!, p]));
  for (const p of movers) {
    const stayer = stayBySeat.get(p.newKey!);
    if (stayer)
      issues.push(
        issue(
          'error',
          'STAY_SEAT_TAKEN',
          `${who(p.emp)}의 새 좌석 ${seatLabel(p.next)}은(는) 이동하지 않는 ${who(stayer.emp)}의 자리입니다.`,
          [p.emp, stayer.emp],
          'new',
        ),
      );
  }

  // 도면과의 대조: 도면이 있는 층의 좌석은 도면에 있어야 한다
  const plan = ctx.plan;
  const onPlannedFloor = (s: Seat | null) => !!plan && !!s && plan.floors.has(floorId(s.building, s.floor));
  if (plan) {
    for (const p of prepared) {
      const sides: [Seat | null, string | null, string, string][] = [
        [p.cur, p.curKey, 'cur', '현재'],
        [p.kind === 'stay' ? null : p.next, p.newKey, 'new', '새'],
      ];
      for (const [seat, key, field, label] of sides)
        if (seat && key && onPlannedFloor(seat) && !plan.keys.has(key))
          issues.push(issue('warning', 'SEAT_NOT_ON_PLAN', `${who(p.emp)}의 ${label} 좌석 ${seatLabel(seat)}이(가) 도면에 없습니다.`, [p.emp], field));
    }
  }

  // 빈 좌석 목록과의 대조 (도면이 있는 층은 도면으로 대조)
  if (ctx.emptySeats.length) {
    const emptyKeys = new Map(ctx.emptySeats.filter(seatComplete).map((s) => [seatKey(s), s]));
    for (const p of prepared) {
      if (p.curKey && emptyKeys.has(p.curKey))
        issues.push(
          issue('error', 'EMPTY_SEAT_OCCUPIED', `${seatLabel(p.cur)}은(는) 빈 좌석으로 등록되어 있지만 ${who(p.emp)}의 현재 좌석입니다.`, [p.emp], 'cur'),
        );
    }
    const curKeys = new Set(prepared.filter((p) => p.curKey).map((p) => p.curKey!));
    for (const p of movers) {
      if (onPlannedFloor(p.next)) continue;
      if (!curKeys.has(p.newKey!) && !emptyKeys.has(p.newKey!))
        issues.push(
          issue(
            'warning',
            'TARGET_NOT_REGISTERED',
            `${who(p.emp)}의 새 좌석 ${seatLabel(p.next)}은(는) 빈 좌석 목록에 없고 현재 사용자도 없습니다. 빈 좌석으로 간주합니다.`,
            [p.emp],
            'new',
          ),
        );
    }
  }

  const errorCount = issues.filter((i) => i.severity === 'error').length;
  return { prepared, issues, errorCount, warningCount: issues.length - errorCount };
}

function groupBy<T>(list: T[], key: (t: T) => string): Map<string, T[]> {
  const m = new Map<string, T[]>();
  for (const t of list) {
    const k = key(t);
    const arr = m.get(k);
    if (arr) arr.push(t);
    else m.set(k, [t]);
  }
  return m;
}
