/**
 * 시연·시험용 배치표 생성기. 같은 층 안의 재배치가 많고 일부는 다른 층·건물로 옮기는, 실제 사내 이동과 비슷한 구성을 만든다.
 * 사람 이름·부서는 가상의 값이다.
 */
import type { EmployeeInput, SharedResource, StagingArea } from '../shared/types.ts';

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

const FAMILY = ['김', '이', '박', '최', '정', '강', '조', '윤', '장', '임', '한', '오', '서', '신', '권', '황', '안', '송', '류', '홍'];
const GIVEN = ['민준', '서연', '도윤', '하은', '시우', '지유', '예준', '서윤', '주원', '지민', '하준', '채원', '지호', '수아', '준서', '지아', '현우', '다은', '건우', '예린', '우진', '소율', '선우', '윤서', '연우', '하린'];
const DEPTS = ['플랫폼개발팀', '데이터팀', '인프라팀', '디자인팀', '품질팀', '재무팀', '인사팀', '영업1팀', '영업2팀', '마케팅팀', '구매팀', '법무팀'];

interface SeatRef {
  building: string;
  floor: string;
  zone: string;
  number: string;
}

export interface SampleOptions {
  seed?: number;
  /** 같은 층 안에서 옮기는 비율 */
  sameFloorRatio?: number;
  newcomers?: number;
  leavers?: number;
  stayers?: number;
}

export function sampleEmployees(n: number, opts: SampleOptions = {}): EmployeeInput[] {
  const r = rng(opts.seed ?? 42);
  const pick = <T>(arr: T[]) => arr[Math.floor(r() * arr.length)];
  const shuffle = <T>(arr: T[]) => {
    for (let i = arr.length - 1; i > 0; i--) {
      const j = Math.floor(r() * (i + 1));
      [arr[i], arr[j]] = [arr[j], arr[i]];
    }
    return arr;
  };
  const floors: { building: string; floor: string }[] = [
    ...['3', '4', '5', '6', '7', '8'].map((f) => ({ building: '본관', floor: f })),
    ...['2', '3', '4'].map((f) => ({ building: '별관', floor: f })),
  ];
  const perFloor = Math.ceil((n * 1.15) / floors.length);
  const zones = ['A', 'B', 'C', 'D'];
  const allSeats: SeatRef[] = [];
  for (const fl of floors)
    for (let k = 0; k < perFloor; k++)
      allSeats.push({ ...fl, zone: zones[k % zones.length], number: String(Math.floor(k / zones.length) + 1) });
  shuffle(allSeats);

  const stayers = opts.stayers ?? Math.round(n * 0.06);
  const leavers = opts.leavers ?? Math.round(n * 0.03);
  const newcomers = opts.newcomers ?? Math.round(n * 0.04);
  const occupants = n - newcomers;
  const cur = allSeats.slice(0, occupants);
  const empties = allSeats.slice(occupants);

  // 새 좌석 후보: 떠나는 자리(유지·퇴거 제외) + 빈 좌석
  const people = cur.map((s, i) => ({ cur: s as SeatRef | null, next: null as SeatRef | null, kind: i < stayers ? 'stay' : i < stayers + leavers ? 'leave' : 'move' }));
  for (let k = 0; k < newcomers; k++) people.push({ cur: null, next: null, kind: 'new' });
  const freed = people.filter((p) => p.kind === 'move' || p.kind === 'leave').map((p) => p.cur!);
  const pool = shuffle([...freed, ...empties]);
  const key = (s: SeatRef) => `${s.building}|${s.floor}`;
  const byFloor = new Map<string, SeatRef[]>();
  for (const s of pool) {
    const k = key(s);
    if (!byFloor.has(k)) byFloor.set(k, []);
    byFloor.get(k)!.push(s);
  }
  const takeAny = () => {
    for (const list of shuffle([...byFloor.values()])) if (list.length) return list.pop()!;
    throw new Error('좌석 부족');
  };
  const sameRatio = opts.sameFloorRatio ?? 0.65;
  for (const p of shuffle(people.filter((q) => q.kind === 'move' || q.kind === 'new'))) {
    const local = p.cur ? byFloor.get(key(p.cur)) : undefined;
    if (p.cur && local && local.length && r() < sameRatio) {
      // 자기 자리는 피한다
      const idx = local.findIndex((s) => s !== p.cur);
      if (idx >= 0) {
        p.next = local.splice(idx, 1)[0];
        continue;
      }
    }
    let s = takeAny();
    if (s === p.cur) {
      const t = takeAny();
      byFloor.get(key(s))!.push(s);
      s = t;
    }
    p.next = s;
  }

  return people.map((p, i) => {
    const name = pick(FAMILY) + pick(GIVEN);
    const c = p.cur;
    const nx = p.kind === 'stay' ? p.cur : p.next;
    const extra: Partial<EmployeeInput> = {};
    const roll = r();
    if (p.kind === 'move' && roll < 0.06) extra.unavailableText = pick(['10:00~11:00', '13:00~14:00', '15:00~16:30', '09:00~10:00']);
    else if (p.kind === 'move' && roll < 0.09) extra.mandatoryText = pick(['13:00~15:00', '09:00~12:00', '15:00~18:00']);
    return {
      empNo: `S${String(20230000 + i * 7 + 13).padStart(8, '0')}`,
      name,
      dept: pick(DEPTS),
      kindInput: p.kind === 'stay' ? '유지' : '',
      curBuilding: c?.building ?? '',
      curFloor: c?.floor ?? '',
      curZone: c?.zone ?? '',
      curNumber: c?.number ?? '',
      newBuilding: nx?.building ?? '',
      newFloor: nx?.floor ?? '',
      newZone: nx?.zone ?? '',
      newNumber: nx?.number ?? '',
      unavailableText: extra.unavailableText ?? '',
      mandatoryText: extra.mandatoryText ?? '',
      stagingPref: 'auto',
      note: '',
      rowNo: i + 2,
    };
  });
}

export function sampleAreas(): Omit<StagingArea, 'id'>[] {
  return [
    { name: '본관 5층 창고', building: '본관', floor: '5', zone: '창고', capacity: 6, note: '카트 6대 분량' },
    { name: '별관 3층 회의실', building: '별관', floor: '3', zone: '대회의실', capacity: 4, note: '' },
  ];
}

export function sampleResources(day: string): Omit<SharedResource, 'id'>[] {
  return [
    {
      name: '본관 화물 엘리베이터',
      building: '본관',
      appliesTo: 'cross_floor',
      capacity: 8,
      windows: [{ start: `${day}T12:00`, end: `${day}T13:00`, capacity: 2 }],
      note: '점심시간에는 일반 이용 우선',
    },
    { name: '별관 엘리베이터', building: '별관', appliesTo: 'cross_floor', capacity: 5, windows: [], note: '' },
  ];
}
