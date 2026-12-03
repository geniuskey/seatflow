import type { Employee, EmployeeKind, Seat, StagingPref } from './types.ts';

export function norm(s: string | null | undefined): string {
  return String(s ?? '')
    .normalize('NFC')
    .trim()
    .replace(/\s+/g, ' ');
}

/** 비교용 정규화: 공백 정리 + 영문 대문자 */
export function normKey(s: string | null | undefined): string {
  return norm(s).toUpperCase();
}

/** '3F', '3층', '3' → '3'. 'B1', '지하1층' → 'B1' */
export function floorKey(floor: string): string {
  let f = normKey(floor).replace(/\s/g, '');
  f = f.replace(/^지하/, 'B');
  f = f.replace(/(층|F)$/i, '');
  return f;
}

export const SEAT_FIELDS = ['building', 'floor', 'zone', 'number'] as const;
export const SEAT_FIELD_LABEL: Record<(typeof SEAT_FIELDS)[number], string> = {
  building: '건물',
  floor: '층',
  zone: '구역',
  number: '좌석 번호',
};

export function curSeatRaw(e: Pick<Employee, 'curBuilding' | 'curFloor' | 'curZone' | 'curNumber'>): Seat {
  return { building: norm(e.curBuilding), floor: norm(e.curFloor), zone: norm(e.curZone), number: norm(e.curNumber) };
}

export function newSeatRaw(e: Pick<Employee, 'newBuilding' | 'newFloor' | 'newZone' | 'newNumber'>): Seat {
  return { building: norm(e.newBuilding), floor: norm(e.newFloor), zone: norm(e.newZone), number: norm(e.newNumber) };
}

export function seatIsEmpty(s: Seat): boolean {
  return SEAT_FIELDS.every((f) => s[f] === '');
}

export function seatMissingFields(s: Seat): (typeof SEAT_FIELDS)[number][] {
  if (seatIsEmpty(s)) return [];
  return SEAT_FIELDS.filter((f) => s[f] === '');
}

export function seatComplete(s: Seat): boolean {
  return SEAT_FIELDS.every((f) => s[f] !== '');
}

export function seatKey(s: Seat): string {
  return [normKey(s.building), floorKey(s.floor), normKey(s.zone), normKey(s.number)].join('|');
}

export function sameSeat(a: Seat | null, b: Seat | null): boolean {
  return !!a && !!b && seatKey(a) === seatKey(b);
}

export function floorLabel(floor: string): string {
  const f = norm(floor);
  return /^\d+$/.test(f) ? `${f}F` : f;
}

/** 예: "본관 3F A-12" */
export function seatLabel(s: Seat | null | undefined): string {
  if (!s) return '-';
  const parts = [s.building, floorLabel(s.floor)].filter(Boolean);
  const tail = [s.zone, s.number].filter(Boolean).join('-');
  return [...parts, tail].filter(Boolean).join(' ');
}

export function locLabel(l: { building: string; floor: string; zone?: string; name?: string }): string {
  return [l.name, l.building, floorLabel(l.floor), l.zone].filter(Boolean).join(' ');
}

const KIND_WORDS: [EmployeeKind, string[]][] = [
  ['move', ['이동', 'MOVE', '자리이동', '좌석이동']],
  ['new', ['신규', '신규입주', '입주', '신규입사', 'NEW']],
  ['leave', ['비움', '비우기', '비우기만', '퇴거', '퇴실', '전출', '자리비움', 'LEAVE']],
  ['stay', ['유지', '미이동', '이동없음', '잔류', 'STAY']],
];

/** 구분 입력값을 해석한다. 빈 값이면 undefined, 알 수 없는 값이면 null */
export function parseKindInput(input: string): EmployeeKind | null | undefined {
  const k = normKey(input).replace(/\s/g, '');
  if (!k) return undefined;
  for (const [kind, words] of KIND_WORDS) if (words.includes(k)) return kind;
  return null;
}

export const KIND_LABEL: Record<EmployeeKind, string> = {
  move: '이동',
  new: '신규 입주',
  leave: '비우기만',
  stay: '유지',
};

export function parseStagingPref(input: string): StagingPref | null {
  const k = normKey(input).replace(/\s/g, '');
  if (!k || k === 'AUTO' || k === '자동') return 'auto';
  if (['FORCE', '지정', '필수', '적치', '경유'].includes(k)) return 'force';
  if (['FORBID', '불가', '금지', '불허'].includes(k)) return 'forbid';
  return null;
}

export const STAGING_PREF_LABEL: Record<StagingPref, string> = {
  auto: '',
  force: '지정',
  forbid: '불가',
};
