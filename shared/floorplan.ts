/**
 * 층별 도면(배치도). 한 층은 구역(A·B·C·D…)으로 나뉘고, 좌석은 구역에 속한다.
 * 좌석 좌표는 구역 왼쪽 위 기준이라 구역을 옮기면 좌석이 함께 움직인다.
 * 좌석의 식별은 배치표와 같은 (건물, 층, 구역 이름, 좌석 번호)다.
 */
import { curSeatRaw, floorKey, newSeatRaw, norm, normKey, parseKindInput, seatComplete, seatIsEmpty, seatKey } from './seats.ts';
import type { Employee, EmployeeInput, EmployeeKind, Seat } from './types.ts';

export interface FpZone {
  id: string;
  name: string;
  x: number;
  y: number;
  w: number;
  h: number;
  color: string;
}

export interface FpSeat {
  id: string;
  zoneId: string;
  number: string;
  /** 구역 왼쪽 위 기준 */
  x: number;
  y: number;
  w: number;
  h: number;
  /** 0: 의자가 아래(위를 보고 앉음), 90, 180, 270 */
  rot: number;
}

/** 회의실·창고·엘리베이터 같은 좌석이 아닌 공간 (층 기준 좌표) */
export interface FpRoom {
  id: string;
  name: string;
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface FpBackground {
  x: number;
  y: number;
  w: number;
  h: number;
  opacity: number;
}

export interface FloorPlanDoc {
  width: number;
  height: number;
  zones: FpZone[];
  seats: FpSeat[];
  rooms: FpRoom[];
  background: FpBackground | null;
}

export interface FloorPlan {
  id: number;
  projectId: number;
  building: string;
  floor: string;
  doc: FloorPlanDoc;
  rev: number;
  /** 배경 도면 이미지 버전(0이면 없음) */
  bgRev: number;
  bgMime: string | null;
  updatedAt: number;
}

export const GRID = 10;
export const SEAT_W = 40;
export const SEAT_H = 30;
export const ZONE_COLORS = ['#2f5bea', '#1c7c4a', '#b5640a', '#6b45c8', '#0f6f8a', '#c4321f', '#5b6472', '#a23b72'];
export const LIMITS = { zones: 200, seats: 5000, rooms: 500, size: 20000, name: 40 };

export function uid(prefix: string): string {
  return `${prefix}${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
}

export function emptyDoc(): FloorPlanDoc {
  return { width: 1600, height: 1000, zones: [], seats: [], rooms: [], background: null };
}

export function floorId(building: string, floor: string): string {
  return `${normKey(building)}|${floorKey(floor)}`;
}

/** 층 정렬: 건물 이름 → 높은 층이 위 */
export function floorSortKey(building: string, floor: string): [string, number] {
  const f = floorKey(floor);
  const n = /^B(\d+)$/.test(f) ? -Number(f.slice(1)) : /^\d+$/.test(f) ? Number(f) : 0;
  return [normKey(building), n];
}

export function compareFloors(a: { building: string; floor: string }, b: { building: string; floor: string }): number {
  const [ab, af] = floorSortKey(a.building, a.floor);
  const [bb, bf] = floorSortKey(b.building, b.floor);
  return ab.localeCompare(bb, 'ko') || bf - af;
}

export function snap(v: number, on = true): number {
  return on ? Math.round(v / GRID) * GRID : Math.round(v);
}

export interface PlacedSeat {
  fp: FpSeat;
  zone: FpZone;
  seat: Seat;
  key: string;
  /** 층 기준 왼쪽 위 */
  x: number;
  y: number;
  cx: number;
  cy: number;
}

/** 회전을 반영한 좌석 외곽(구역 기준) */
export function seatBox(s: Pick<FpSeat, 'x' | 'y' | 'w' | 'h' | 'rot'>): { x: number; y: number; w: number; h: number } {
  const side = s.rot === 90 || s.rot === 270;
  const w = side ? s.h : s.w;
  const h = side ? s.w : s.h;
  return { x: s.x + (s.w - w) / 2, y: s.y + (s.h - h) / 2, w, h };
}

export function placedSeats(building: string, floor: string, doc: FloorPlanDoc): PlacedSeat[] {
  const zones = new Map(doc.zones.map((z) => [z.id, z]));
  const out: PlacedSeat[] = [];
  for (const fp of doc.seats) {
    const zone = zones.get(fp.zoneId);
    if (!zone) continue;
    const seat: Seat = { building: norm(building), floor: norm(floor), zone: norm(zone.name), number: norm(fp.number) };
    const x = zone.x + fp.x;
    const y = zone.y + fp.y;
    out.push({ fp, zone, seat, key: seatKey(seat), x, y, cx: x + fp.w / 2, cy: y + fp.h / 2 });
  }
  return out;
}

export function planSeats(plans: Pick<FloorPlan, 'building' | 'floor' | 'doc'>[]): Seat[] {
  return plans.flatMap((p) => placedSeats(p.building, p.floor, p.doc).filter((s) => seatComplete(s.seat)).map((s) => s.seat));
}

export function nextZoneName(doc: FloorPlanDoc): string {
  const used = new Set(doc.zones.map((z) => normKey(z.name)));
  for (let i = 0; i < 26; i++) {
    const c = String.fromCharCode(65 + i);
    if (!used.has(c)) return c;
  }
  for (let i = 1; ; i++) if (!used.has(`Z${i}`)) return `Z${i}`;
}

/** 구역 안 마지막 번호 다음. 'C-12'처럼 앞말이 있으면 그대로 이어 쓴다 */
export function nextSeatNumbers(doc: FloorPlanDoc, zoneId: string, count = 1): string[] {
  let prefix = '';
  let max = 0;
  const used = new Set<string>();
  for (const s of doc.seats) {
    if (s.zoneId !== zoneId) continue;
    used.add(normKey(s.number));
    const m = /^(.*?)(\d+)$/.exec(s.number.trim());
    if (m && Number(m[2]) >= max) {
      max = Number(m[2]);
      prefix = m[1];
    }
  }
  const out: string[] = [];
  for (let n = max + 1; out.length < count; n++) {
    const v = `${prefix}${n}`;
    if (!used.has(normKey(v))) out.push(v);
  }
  return out;
}

/** 좌석 순서: 행 우선(위→아래, 왼쪽→오른쪽) 또는 열 우선 */
export function readingOrder<T>(items: T[], pos: (t: T) => { x: number; y: number; h: number; w: number }, mode: 'row' | 'col' = 'row'): T[] {
  const list = items.map((t) => ({ t, p: pos(t) }));
  const a = mode === 'row' ? 'y' : 'x';
  const b = mode === 'row' ? 'x' : 'y';
  const size = mode === 'row' ? 'h' : 'w';
  list.sort((p, q) => p.p[a] - q.p[a] || p.p[b] - q.p[b]);
  // 가까운 높이(폭)는 같은 줄로 본다
  const lines: (typeof list)[] = [];
  for (const it of list) {
    const line = lines[lines.length - 1];
    if (line && Math.abs(it.p[a] - line[0].p[a]) < line[0].p[size] / 2) line.push(it);
    else lines.push([it]);
  }
  return lines.flatMap((l) => l.sort((p, q) => p.p[b] - q.p[b]).map((x) => x.t));
}

export interface DocIssue {
  kind: 'dupZone' | 'dupSeat' | 'noNumber' | 'outside';
  message: string;
  ids: string[];
}

export function docIssues(doc: FloorPlanDoc): DocIssue[] {
  const out: DocIssue[] = [];
  const zoneByName = new Map<string, FpZone[]>();
  for (const z of doc.zones) {
    const k = normKey(z.name);
    zoneByName.set(k, [...(zoneByName.get(k) ?? []), z]);
  }
  for (const [, list] of zoneByName)
    if (list.length > 1) out.push({ kind: 'dupZone', message: `구역 이름 '${list[0].name}'이(가) ${list.length}개입니다.`, ids: list.map((z) => z.id) });
  for (const z of doc.zones) if (!z.name.trim()) out.push({ kind: 'dupZone', message: '이름 없는 구역이 있습니다.', ids: [z.id] });
  const zones = new Map(doc.zones.map((z) => [z.id, z]));
  const byNum = new Map<string, FpSeat[]>();
  for (const s of doc.seats) {
    const z = zones.get(s.zoneId);
    if (!z) continue;
    if (!s.number.trim()) {
      out.push({ kind: 'noNumber', message: `${z.name} 구역에 번호 없는 좌석이 있습니다.`, ids: [s.id] });
      continue;
    }
    const k = `${normKey(z.name)}|${normKey(s.number)}`;
    byNum.set(k, [...(byNum.get(k) ?? []), s]);
    const b = seatBox(s);
    const cx = b.x + b.w / 2;
    const cy = b.y + b.h / 2;
    if (cx < 0 || cy < 0 || cx > z.w || cy > z.h) out.push({ kind: 'outside', message: `${z.name}-${s.number} 좌석이 구역 밖에 있습니다.`, ids: [s.id] });
  }
  for (const [, list] of byNum)
    if (list.length > 1) {
      const z = zones.get(list[0].zoneId)!;
      out.push({ kind: 'dupSeat', message: `${z.name}-${list[0].number} 번호가 ${list.length}개 좌석에 있습니다.`, ids: list.map((s) => s.id) });
    }
  return out;
}

/** 좌석 묶음 모양. back: 두 줄이 책상을 맞대고 마주 봄 */
export function blockSeats(rows: number, cols: number, back = true): { x: number; y: number; rot: number }[] {
  const out: { x: number; y: number; rot: number }[] = [];
  for (let r = 0; r < rows; r++) {
    // 두 줄씩 마주 보는 묶음, 묶음 사이 통로
    const pair = Math.floor(r / 2);
    const top = r % 2 === 0;
    const y = back ? pair * (SEAT_H * 2 + 50) + (top ? 0 : SEAT_H) : r * (SEAT_H + 30);
    for (let c = 0; c < cols; c++) out.push({ x: c * SEAT_W, y, rot: back && top && rows > 1 ? 180 : 0 });
  }
  return out;
}

const naturalCmp = (a: string, b: string) => a.localeCompare(b, 'ko', { numeric: true });

/** 배치표에 적힌 좌석으로 도면 초안을 만든다: 구역마다 마주 보는 4×2 묶음으로 번호 순서대로 놓는다 */
export function generateDoc(seats: Seat[]): FloorPlanDoc {
  const doc = emptyDoc();
  const byZone = new Map<string, { name: string; numbers: Map<string, string> }>();
  for (const s of seats) {
    if (!seatComplete(s)) continue;
    const k = normKey(s.zone);
    let z = byZone.get(k);
    if (!z) byZone.set(k, (z = { name: norm(s.zone), numbers: new Map() }));
    z.numbers.set(normKey(s.number), norm(s.number));
  }
  const zoneList = [...byZone.values()].sort((a, b) => naturalCmp(a.name, b.name));
  const POD_COLS = 4;
  const POD_W = POD_COLS * SEAT_W;
  const POD_H = SEAT_H * 2;
  const GAP_X = 40;
  const GAP_Y = 50;
  const PAD = 30;
  const TOP = 40;
  let x = 40;
  let y = 40;
  let rowH = 0;
  // 구역을 바둑판으로: 4개면 2×2, 9개면 3×3
  const perLine = Math.min(4, Math.ceil(Math.sqrt(zoneList.length)));
  zoneList.forEach((zl, zi) => {
    const numbers = [...zl.numbers.values()].sort(naturalCmp);
    const pods = Math.max(1, Math.ceil(numbers.length / (POD_COLS * 2)));
    const perRow = Math.max(1, Math.min(3, Math.ceil(Math.sqrt(pods))));
    const podRows = Math.ceil(pods / perRow);
    const w = PAD * 2 + perRow * POD_W + (perRow - 1) * GAP_X;
    const h = TOP + PAD + podRows * POD_H + (podRows - 1) * GAP_Y;
    if (zi > 0 && zi % perLine === 0) {
      x = 40;
      y += rowH + 60;
      rowH = 0;
    }
    const zone: FpZone = { id: uid('z'), name: zl.name, x, y, w, h, color: ZONE_COLORS[zi % ZONE_COLORS.length] };
    doc.zones.push(zone);
    numbers.forEach((num, i) => {
      const pod = Math.floor(i / (POD_COLS * 2));
      const inPod = i % (POD_COLS * 2);
      const top = inPod < POD_COLS;
      const px = PAD + (pod % perRow) * (POD_W + GAP_X);
      const py = TOP + Math.floor(pod / perRow) * (POD_H + GAP_Y);
      doc.seats.push({
        id: uid('s'),
        zoneId: zone.id,
        number: num,
        x: px + (inPod % POD_COLS) * SEAT_W,
        y: py + (top ? 0 : SEAT_H),
        w: SEAT_W,
        h: SEAT_H,
        rot: top ? 180 : 0,
      });
    });
    x += w + 60;
    rowH = Math.max(rowH, h);
  });
  doc.width = Math.max(800, ...doc.zones.map((z) => z.x + z.w + 40));
  doc.height = Math.max(500, ...doc.zones.map((z) => z.y + z.h + 40));
  return doc;
}

/**
 * 도면을 고쳐 좌석 이름(건물·층·구역·번호)이 바뀐 경우, 배치표에서 쓰던 이전 좌석 → 새 좌석.
 * 좌석은 도면 안의 고유 id로 이어 본다.
 */
export function seatRenames(
  before: Pick<FloorPlan, 'building' | 'floor' | 'doc'>,
  after: Pick<FloorPlan, 'building' | 'floor' | 'doc'>,
): Map<string, Seat> {
  const old = new Map(placedSeats(before.building, before.floor, before.doc).map((s) => [s.fp.id, s]));
  const out = new Map<string, Seat>();
  for (const s of placedSeats(after.building, after.floor, after.doc)) {
    const o = old.get(s.fp.id);
    if (o && o.key !== s.key && seatComplete(s.seat)) out.set(o.key, s.seat);
  }
  return out;
}

// ---- 서버로 받은 도면 정리
const num = (v: unknown, min: number, max: number, d = 0) => {
  const n = Number(v);
  return Number.isFinite(n) ? Math.min(max, Math.max(min, Math.round(n * 10) / 10)) : d;
};
const text = (v: unknown, max = LIMITS.name) => norm(String(v ?? '')).slice(0, max);
const color = (v: unknown) => (/^#[0-9a-f]{6}$/i.test(String(v)) ? String(v) : ZONE_COLORS[0]);

export class DocError extends Error {}

export function cleanDoc(raw: unknown): FloorPlanDoc {
  if (!raw || typeof raw !== 'object') throw new DocError('도면 형식이 잘못되었습니다.');
  const r = raw as Record<string, unknown>;
  const arr = (v: unknown, max: number, what: string): Record<string, unknown>[] => {
    if (v === undefined) return [];
    if (!Array.isArray(v)) throw new DocError(`${what} 형식이 잘못되었습니다.`);
    if (v.length > max) throw new DocError(`${what}은(는) 한 층에 ${max.toLocaleString()}개까지입니다.`);
    return v.filter((x) => x && typeof x === 'object');
  };
  const ids = new Set<string>();
  const id = (v: unknown, p: string) => {
    let s = String(v ?? '').replace(/[^\w-]/g, '').slice(0, 40);
    if (!s || ids.has(s)) s = uid(p);
    ids.add(s);
    return s;
  };
  const S = LIMITS.size;
  const zones: FpZone[] = arr(r.zones, LIMITS.zones, '구역').map((z) => ({
    id: id(z.id, 'z'),
    name: text(z.name),
    x: num(z.x, -S, S),
    y: num(z.y, -S, S),
    w: num(z.w, 20, S, 300),
    h: num(z.h, 20, S, 200),
    color: color(z.color),
  }));
  const zoneIds = new Set(zones.map((z) => z.id));
  const seats: FpSeat[] = arr(r.seats, LIMITS.seats, '좌석')
    .filter((s) => zoneIds.has(String(s.zoneId)))
    .map((s) => ({
      id: id(s.id, 's'),
      zoneId: String(s.zoneId),
      number: text(s.number),
      x: num(s.x, -S, S),
      y: num(s.y, -S, S),
      w: num(s.w, 10, 400, SEAT_W),
      h: num(s.h, 10, 400, SEAT_H),
      rot: [0, 90, 180, 270].includes(Number(s.rot)) ? Number(s.rot) : 0,
    }));
  const rooms: FpRoom[] = arr(r.rooms, LIMITS.rooms, '공간').map((x) => ({
    id: id(x.id, 'r'),
    name: text(x.name),
    x: num(x.x, -S, S),
    y: num(x.y, -S, S),
    w: num(x.w, 10, S, 120),
    h: num(x.h, 10, S, 80),
  }));
  const b = r.background as Record<string, unknown> | null | undefined;
  const background: FpBackground | null =
    b && typeof b === 'object'
      ? { x: num(b.x, -S, S), y: num(b.y, -S, S), w: num(b.w, 10, S * 2, 1600), h: num(b.h, 10, S * 2, 1000), opacity: num(b.opacity, 0, 1, 0.5) }
      : null;
  return { width: num(r.width, 200, S, 1600), height: num(r.height, 200, S, 1000), zones, seats, rooms, background };
}

// ---- AS-IS / TO-BE 좌석 지정
export type Side = 'cur' | 'new';

/** 화면에서 보는 좌석: 유지 직원의 TO-BE는 현재 좌석 */
export function effectiveSeat(e: Employee, kind: EmployeeKind | null | undefined, side: Side): Seat | null {
  const cur = curSeatRaw(e);
  if (side === 'cur') return seatComplete(cur) ? cur : null;
  const next = newSeatRaw(e);
  if (seatComplete(next)) return next;
  if (seatIsEmpty(next) && (kind === 'stay' || parseKindInput(e.kindInput) === 'stay') && seatComplete(cur)) return cur;
  return null;
}

const FIELDS: Record<Side, ['curBuilding', 'curFloor', 'curZone', 'curNumber'] | ['newBuilding', 'newFloor', 'newZone', 'newNumber']> = {
  cur: ['curBuilding', 'curFloor', 'curZone', 'curNumber'],
  new: ['newBuilding', 'newFloor', 'newZone', 'newNumber'],
};

export type SeatPatch = Pick<Partial<EmployeeInput>, 'kindInput' | (typeof FIELDS)['cur'][number] | (typeof FIELDS)['new'][number]>;

/**
 * 한 직원의 AS-IS 또는 TO-BE 좌석을 바꾸는 배치표 수정.
 * 구분을 직접 적어 둔 경우 좌석과 어긋나지 않도록 구분을 비워 좌석으로 판단하게 한다
 * (단, '유지'이면서 새 좌석을 비워 둔 직원의 현재 좌석만 바꾸면 계속 유지).
 */
export function seatPatch(e: Employee, side: Side, seat: Seat | null): SeatPatch {
  const [b, f, z, n] = FIELDS[side];
  const out: SeatPatch = { [b]: seat?.building ?? '', [f]: seat?.floor ?? '', [z]: seat?.zone ?? '', [n]: seat?.number ?? '' };
  const k = parseKindInput(e.kindInput);
  if (k !== undefined) {
    const keepStay = side === 'cur' && k === 'stay' && seat !== null && seatIsEmpty(newSeatRaw(e));
    if (!keepStay) out.kindInput = '';
  }
  return out;
}

export interface SeatChange {
  employeeId: number;
  side: Side;
  seat: Seat | null;
}

/**
 * 직원을 좌석에 놓을 때의 변경. 그 좌석을 같은 쪽(AS-IS/TO-BE)에서 쓰던 사람은 옮겨 오는 사람의 이전 좌석과 맞바꾼다.
 * target이 null이면 그쪽 좌석을 비운다.
 */
export function dropChanges(
  employees: Employee[],
  kinds: Record<number, EmployeeKind | null>,
  side: Side,
  employeeId: number,
  target: Seat | null,
): SeatChange[] {
  const a = employees.find((e) => e.id === employeeId);
  if (!a) return [];
  const from = effectiveSeat(a, kinds[a.id], side);
  if (!target) return from ? [{ employeeId, side, seat: null }] : [];
  const tk = seatKey(target);
  if (from && seatKey(from) === tk) {
    // 유지 직원(새 좌석 칸 비움)의 TO-BE를 자기 자리로 놓으면 변화 없음
    return [];
  }
  const out: SeatChange[] = [{ employeeId, side, seat: target }];
  const holds = (e: Employee) => {
    const s = effectiveSeat(e, kinds[e.id], side);
    return !!s && seatKey(s) === tk;
  };
  const b = employees.find((e) => e.id !== employeeId && holds(e));
  if (b) out.push({ employeeId: b.id, side, seat: from });
  return out;
}

/** 변경 → 직원별 배치표 수정(같은 직원의 여러 변경은 합친다) */
export function changesToPatches(employees: Employee[], changes: SeatChange[]): { id: number; patch: SeatPatch }[] {
  const byId = new Map(employees.map((e) => [e.id, { ...e }]));
  const out = new Map<number, SeatPatch>();
  for (const c of changes) {
    const e = byId.get(c.employeeId);
    if (!e) continue;
    const p = seatPatch(e, c.side, c.seat);
    Object.assign(e, p);
    out.set(e.id, { ...(out.get(e.id) ?? {}), ...p });
  }
  return [...out].map(([id, patch]) => ({ id, patch }));
}

/** 되돌리기용: patch가 바꾸는 칸의 지금 값 */
export function inversePatches(employees: Employee[], patches: { id: number; patch: SeatPatch }[]): { id: number; patch: SeatPatch }[] {
  const byId = new Map(employees.map((e) => [e.id, e]));
  return patches
    .filter((p) => byId.has(p.id))
    .map(({ id, patch }) => {
      const e = byId.get(id)!;
      const inv: Record<string, string> = {};
      for (const k of Object.keys(patch)) inv[k] = String(e[k as keyof Employee] ?? '');
      return { id, patch: inv as SeatPatch };
    });
}
