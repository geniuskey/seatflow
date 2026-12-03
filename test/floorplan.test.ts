import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { createApp, type App } from '../server/app.ts';
import { openDb } from '../server/db.ts';
import {
  changesToPatches,
  cleanDoc,
  docIssues,
  dropChanges,
  effectiveSeat,
  generateDoc,
  inversePatches,
  nextSeatNumbers,
  nextZoneName,
  placedSeats,
  readingOrder,
  seatRenames,
  type FloorPlanDoc,
} from '../shared/floorplan.ts';
import { seatKey, seatLabel } from '../shared/seats.ts';
import type { Employee, EmployeeKind, Seat } from '../shared/types.ts';
import { validateEmployees } from '../shared/validate.ts';
import { DAY, emp, resetIds, settings, TZ } from './helpers.ts';

const seat = (z: string, n: string, floor = '3', building = '본관'): Seat => ({ building, floor, zone: z, number: n });

function kindsOf(list: Employee[]): Record<number, EmployeeKind | null> {
  const v = validateEmployees(list, { timezone: TZ, windows: settings().windows, emptySeats: [] });
  return Object.fromEntries(v.prepared.map((p) => [p.emp.id, p.kind]));
}

/** 변경을 직원 목록에 적용 */
function apply(list: Employee[], patches: { id: number; patch: Partial<Employee> }[]): Employee[] {
  return list.map((e) => {
    const p = patches.find((x) => x.id === e.id);
    return p ? { ...e, ...p.patch } : e;
  });
}

describe('도면 모델', () => {
  it('배치표 좌석으로 구역별 도면 초안을 만든다', () => {
    const seats = [...['1', '2', '3', '10', '11'].map((n) => seat('C', n)), ...Array.from({ length: 20 }, (_, i) => seat('D', String(i + 1)))];
    const doc = generateDoc([...seats, seat('C', '2')]);
    assert.deepEqual(
      doc.zones.map((z) => z.name),
      ['C', 'D'],
    );
    const placed = placedSeats('본관', '3', doc);
    assert.equal(placed.length, 25);
    assert.deepEqual(new Set(placed.map((p) => p.key)), new Set(seats.map(seatKey)));
    assert.deepEqual(docIssues(doc), []);
    // 같은 구역 안에서 번호 순서대로 읽힌다
    const c = placed.filter((p) => p.seat.zone === 'C');
    assert.deepEqual(
      readingOrder(c, (p) => ({ x: p.x, y: p.y, w: p.fp.w, h: p.fp.h })).map((p) => p.seat.number),
      ['1', '2', '3', '10', '11'],
    );
    // 구역끼리 겹치지 않는다
    const [zc, zd] = doc.zones;
    assert.ok(zc.x + zc.w <= zd.x || zc.y + zc.h <= zd.y);
  });

  it('다음 구역 이름·좌석 번호를 고른다', () => {
    const doc = generateDoc([seat('A', 'C-7'), seat('A', 'C-9'), seat('B', '1')]);
    assert.equal(nextZoneName(doc), 'C');
    const a = doc.zones.find((z) => z.name === 'A')!;
    assert.deepEqual(nextSeatNumbers(doc, a.id, 2), ['C-10', 'C-11']);
  });

  it('번호 중복·구역 밖 좌석을 알려 준다', () => {
    const doc = generateDoc([seat('A', '1'), seat('A', '2')]);
    doc.seats[1].number = '1';
    doc.seats[0].x = -500;
    const kinds = docIssues(doc).map((i) => i.kind).sort();
    assert.deepEqual(kinds, ['dupSeat', 'outside']);
  });

  it('구역 이름·좌석 번호를 바꾸면 이전 좌석 → 새 좌석을 알려 준다', () => {
    const before = { building: '본관', floor: '3', doc: generateDoc([seat('A', '1'), seat('A', '2'), seat('B', '1')]) };
    const doc: FloorPlanDoc = structuredClone(before.doc);
    doc.zones.find((z) => z.name === 'A')!.name = 'A1';
    // B-1 ↔ 번호 맞바꾸기는 없고, A-1과 A-2 번호를 맞바꾼다
    const [s1, s2] = doc.seats.filter((s) => s.zoneId === doc.zones[0].id);
    [s1.number, s2.number] = [s2.number, s1.number];
    const m = seatRenames(before, { building: '본관', floor: '3F', doc });
    assert.equal(m.size, 2);
    assert.equal(seatLabel(m.get(seatKey(seat('A', '1')))), '본관 3F A1-2');
    assert.equal(seatLabel(m.get(seatKey(seat('A', '2')))), '본관 3F A1-1');
    // 층 이름 표기만 바뀐 B-1은 같은 좌석
    assert.equal(m.has(seatKey(seat('B', '1'))), false);
  });

  it('받은 도면을 정리한다', () => {
    const doc = cleanDoc({
      width: 'x',
      zones: [{ id: 'z1', name: '  C  ', x: 1.234, y: 0, w: 5, h: 100, color: 'red' }],
      seats: [
        { id: 's1', zoneId: 'z1', number: 7, x: 0, y: 0, rot: 45 },
        { id: 's1', zoneId: 'z1', number: '8', x: 40, y: 0, rot: 90 },
        { id: 's3', zoneId: 'nope', number: '9' },
      ],
      background: { x: 0, y: 0, w: 100, h: 100, opacity: 3 },
    });
    assert.equal(doc.width, 1600);
    assert.equal(doc.zones[0].name, 'C');
    assert.equal(doc.zones[0].x, 1.2);
    assert.equal(doc.zones[0].w, 20);
    assert.match(doc.zones[0].color, /^#/);
    assert.equal(doc.seats.length, 2);
    assert.notEqual(doc.seats[0].id, doc.seats[1].id);
    assert.equal(doc.seats[0].number, '7');
    assert.equal(doc.seats[0].rot, 0);
    assert.equal(doc.background!.opacity, 1);
    assert.throws(() => cleanDoc({ seats: 'x' }));
  });
});

describe('도면에서 AS-IS·TO-BE 좌석 지정', () => {
  it('빈 좌석에 놓으면 그 좌석으로, 사람이 있으면 맞바꾼다', () => {
    resetIds();
    let list = [emp('가', '본관|3|A|1', '본관|3|A|5'), emp('나', '본관|3|A|2', '본관|3|A|6'), emp('다', '본관|3|A|3', null, { kindInput: '유지' })];
    const [a, b, c] = list;
    // 빈 좌석
    let ch = dropChanges(list, kindsOf(list), 'new', a.id, seat('A', '9'));
    assert.deepEqual(ch, [{ employeeId: a.id, side: 'new', seat: seat('A', '9') }]);
    // 나의 TO-BE 자리에 가를 놓으면 나는 가의 이전 TO-BE(A-5)로
    ch = dropChanges(list, kindsOf(list), 'new', a.id, seat('A', '6'));
    let patches = changesToPatches(list, ch);
    list = apply(list, patches);
    assert.equal(seatLabel(effectiveSeat(list[0], null, 'new')), '본관 3F A-6');
    assert.equal(seatLabel(effectiveSeat(list[1], null, 'new')), '본관 3F A-5');
    // 유지 직원의 자리(TO-BE도 같은 자리)에 놓으면 유지 직원은 가의 이전 자리로, 구분은 좌석으로 판단
    const kinds = kindsOf(list);
    assert.equal(seatLabel(effectiveSeat(c, kinds[c.id], 'new')), '본관 3F A-3');
    ch = dropChanges(list, kinds, 'new', a.id, seat('A', '3'));
    patches = changesToPatches(list, ch);
    const undo = inversePatches(list, patches);
    list = apply(list, patches);
    const c2 = list.find((e) => e.id === c.id)!;
    assert.equal(c2.kindInput, '');
    assert.equal(seatLabel(effectiveSeat(c2, null, 'new')), '본관 3F A-6');
    assert.equal(kindsOf(list)[c.id], 'move');
    // 되돌리기
    list = apply(list, undo);
    assert.equal(list.find((e) => e.id === c.id)!.kindInput, '유지');
    assert.equal(kindsOf(list)[c.id], 'stay');
    assert.equal(seatLabel(effectiveSeat(list[0], null, 'new')), '본관 3F A-6');
    // 자기 자리에 다시 놓으면 변화 없음, null이면 비움
    assert.deepEqual(dropChanges(list, kindsOf(list), 'new', b.id, seat('A', '5')), []);
    patches = changesToPatches(list, dropChanges(list, kindsOf(list), 'new', b.id, null));
    list = apply(list, patches);
    assert.equal(kindsOf(list)[b.id], 'leave');
  });

  it('AS-IS를 옮겨도 TO-BE를 비운 유지 직원은 계속 유지', () => {
    resetIds();
    let list = [emp('가', '본관|3|A|1', null, { kindInput: '유지' })];
    list = apply(list, changesToPatches(list, dropChanges(list, kindsOf(list), 'cur', list[0].id, seat('B', '4'))));
    assert.equal(list[0].kindInput, '유지');
    assert.equal(kindsOf(list)[list[0].id], 'stay');
    // 이동으로 적어 둔 직원의 현재 좌석을 지우면 구분을 비운다(→ 신규 입주)
    let l2 = [emp('나', '본관|3|A|1', '본관|3|A|2', { kindInput: '이동' })];
    l2 = apply(l2, changesToPatches(l2, dropChanges(l2, kindsOf(l2), 'cur', l2[0].id, null)));
    assert.equal(l2[0].kindInput, '');
    assert.equal(kindsOf(l2)[l2[0].id], 'new');
  });

  it('도면에 없는 좌석을 경고한다', () => {
    resetIds();
    const list = [emp('가', '본관|3|A|1', '본관|3|A|99'), emp('나', '본관|4|A|1', '본관|3F|A|2')];
    const doc = generateDoc([seat('A', '1'), seat('A', '2')]);
    const keys = new Set(placedSeats('본관', '3', doc).map((p) => p.key));
    const r = validateEmployees(list, { timezone: TZ, windows: settings().windows, emptySeats: [], plan: { floors: new Set(['본관|3']), keys } });
    const w = r.issues.filter((i) => i.code === 'SEAT_NOT_ON_PLAN');
    assert.equal(w.length, 1);
    assert.match(w[0].message, /A-99/);
  });
});

describe('도면 API', () => {
  let server: Server;
  let app: App;
  let base = '';
  let dir = '';
  let cookie = '';
  async function call(method: string, path: string, body?: unknown, raw?: Buffer) {
    const headers: Record<string, string> = { 'x-seatflow': '1', cookie };
    let payload: BodyInit | undefined;
    if (raw) {
      payload = new Uint8Array(raw);
      headers['content-type'] = 'application/octet-stream';
    } else if (body !== undefined) {
      payload = JSON.stringify(body);
      headers['content-type'] = 'application/json';
    }
    const res = await fetch(base + path, { method, headers, body: payload });
    const type = res.headers.get('content-type') ?? '';
    const data = type.includes('json') ? await res.json() : Buffer.from(await res.arrayBuffer());
    return { status: res.status, data: data as any, res };
  }

  before(async () => {
    dir = mkdtempSync(join(tmpdir(), 'seatflow-fp-'));
    process.env.SEATFLOW_ADMIN_PASSWORD = 'admin-pass-1';
    app = createApp({ db: openDb(':memory:'), dataDir: dir });
    server = createServer(app.handle);
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const addr = server.address();
    base = `http://127.0.0.1:${typeof addr === 'object' && addr ? addr.port : 0}`;
    const login = await call('POST', '/api/login', { role: 'admin', password: 'admin-pass-1' });
    cookie = login.res.headers.get('set-cookie')!.split(';')[0];
  });
  after(() => {
    app.hub.close();
    server.close();
    rmSync(dir, { recursive: true, force: true });
    delete process.env.SEATFLOW_ADMIN_PASSWORD;
  });

  it('배치표로 초안 → 이름 바꾸면 배치표 반영 → 끌어 놓기 → 배경 → 다른 프로젝트로 복사', async () => {
    const p = (await call('POST', '/api/projects', { name: '도면 시험', settings: { windows: [{ start: `${DAY}T09:00`, end: `${DAY}T18:00` }] } })).data.project;
    const people = [
      ['E1', '가', '본관', '3', 'C', '1', '본관', '3', 'D', '1'],
      ['E2', '나', '본관', '3', 'C', '2', '본관', '4', 'A', '1'],
      ['E3', '다', '본관', '4', 'A', '1', '', '', '', ''],
    ];
    for (const [empNo, name, cb, cf, cz, cn, nb, nf, nz, nn] of people)
      await call('POST', `/api/projects/${p.id}/employees`, {
        empNo, name, curBuilding: cb, curFloor: cf, curZone: cz, curNumber: cn, newBuilding: nb, newFloor: nf, newZone: nz, newNumber: nn,
      });
    const gen = await call('POST', `/api/projects/${p.id}/floorplans/generate`);
    assert.equal(gen.status, 200, JSON.stringify(gen.data));
    assert.equal(gen.data.created, 2);
    assert.equal((await call('POST', `/api/projects/${p.id}/floorplans/generate`)).status, 400);
    const f3 = gen.data.floorplans.find((f: any) => f.floor === '3');
    assert.deepEqual(f3.doc.zones.map((z: any) => z.name), ['C', 'D']);
    // 같은 층 중복 금지
    assert.equal((await call('POST', `/api/projects/${p.id}/floorplans`, { building: '본관', floor: '3F' })).status, 409);

    // 도면에 좌석이 있으면 경고 없음, 도면 좌석을 지우면 경고
    let roster = (await call('GET', `/api/projects/${p.id}/employees`)).data;
    assert.equal(roster.issues.filter((i: any) => i.code === 'SEAT_NOT_ON_PLAN').length, 0);

    // 구역 C → C1, 좌석 C-1 → 101 : 배치표도 따라 바뀐다
    const doc = structuredClone(f3.doc);
    const zc = doc.zones.find((z: any) => z.name === 'C');
    zc.name = 'C1';
    doc.seats.find((s: any) => s.zoneId === zc.id && s.number === '1').number = '101';
    const saved = await call('PUT', `/api/floorplans/${f3.id}`, { building: '본관', floor: '3', doc, baseRev: f3.rev });
    assert.equal(saved.status, 200, JSON.stringify(saved.data));
    assert.equal(saved.data.renamed, 2);
    roster = (await call('GET', `/api/projects/${p.id}/employees`)).data;
    const ga = roster.employees.find((e: any) => e.empNo === 'E1');
    assert.equal(`${ga.curZone}-${ga.curNumber}`, 'C1-101');
    assert.equal(roster.employees.find((e: any) => e.empNo === 'E2').curZone, 'C1');
    // 오래된 rev로 저장하면 거부
    const stale = await call('PUT', `/api/floorplans/${f3.id}`, { doc, baseRev: f3.rev });
    assert.equal(stale.status, 409);
    assert.equal(stale.data.code, 'STALE_LAYOUT');

    // 끌어 놓기: 여러 직원을 한 번에
    const rev0 = roster.dataRev;
    const b = await call('POST', `/api/projects/${p.id}/employees/batch`, {
      patches: [
        { id: ga.id, patch: { newZone: 'D', newNumber: '2', token: 'hack' } },
        { id: 999999, patch: { name: 'x' } },
      ],
    });
    assert.equal(b.status, 200);
    assert.equal(b.data.updated, 1);
    roster = (await call('GET', `/api/projects/${p.id}/employees`)).data;
    assert.equal(roster.dataRev, rev0 + 1);
    const ga2 = roster.employees.find((e: any) => e.empNo === 'E1');
    assert.equal(ga2.newNumber, '2');
    assert.equal(ga2.token, ga.token);
    // D-2는 도면에 없다 → 경고
    assert.equal(roster.issues.filter((i: any) => i.code === 'SEAT_NOT_ON_PLAN').length, 1);

    // 배경 도면
    const png = Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d4944415478da63f8ffff3f0005fe02fea7d6a0d10000000049454e44ae426082', 'hex');
    assert.equal((await call('PUT', `/api/floorplans/${f3.id}/background`, undefined, Buffer.from('not an image'))).status, 400);
    const up = await call('PUT', `/api/floorplans/${f3.id}/background?w=200&h=100`, undefined, png);
    assert.equal(up.status, 200, JSON.stringify(up.data));
    assert.equal(up.data.floorplan.bgMime, 'image/png');
    assert.equal(up.data.floorplan.doc.background.h, Math.round(up.data.floorplan.doc.background.w / 2));
    const img = await call('GET', `/api/floorplans/${f3.id}/background`);
    assert.equal(img.status, 200);
    assert.equal(img.res.headers.get('content-type'), 'image/png');
    assert.deepEqual(img.data, png);
    const svg = await call('PUT', `/api/floorplans/${f3.id}/background`, undefined, Buffer.from('<?xml version="1.0"?><svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>'));
    assert.equal(svg.status, 200);
    const svgGet = await call('GET', `/api/floorplans/${f3.id}/background`);
    assert.match(svgGet.res.headers.get('content-security-policy')!, /sandbox/);

    // 직원 안내 화면: 내 자리가 있는 층 도면만, 로그인 없이
    const f4 = gen.data.floorplans.find((f: any) => f.floor === '4');
    const me = await fetch(`${base}/api/e/${ga.token}`).then((r) => r.json());
    assert.deepEqual(me.floors.map((f: any) => f.id), [f3.id]);
    assert.equal(me.floors[0].hasBg, true);
    assert.ok(me.floors[0].doc.seats.length > 0);
    assert.equal(JSON.stringify(me.floors).includes('나'), false);
    const mine = await fetch(`${base}/api/e/${ga.token}/floorplans/${f3.id}/background`);
    assert.equal(mine.status, 200);
    assert.match(mine.headers.get('content-security-policy')!, /sandbox/);
    // 내 자리가 없는 층의 배경은 볼 수 없다
    assert.equal((await fetch(`${base}/api/e/${ga.token}/floorplans/${f4.id}/background`)).status, 404);
    assert.equal((await fetch(`${base}/api/e/not-a-valid-token-123/floorplans/${f3.id}/background`)).status, 404);

    // 다른 프로젝트로 복사 (배경 포함), 이미 있는 층은 건너뜀
    const q = (await call('POST', '/api/projects', { name: '다음 이사' })).data.project;
    await call('POST', `/api/projects/${q.id}/floorplans`, { building: '본관', floor: '4' });
    const imp = await call('POST', `/api/projects/${q.id}/floorplans/import`, { fromProjectId: p.id });
    assert.equal(imp.status, 200, JSON.stringify(imp.data));
    assert.deepEqual([imp.data.created, imp.data.skipped], [1, 1]);
    const copied = imp.data.floorplans.find((f: any) => f.floor === '3');
    assert.equal(copied.bgMime, 'image/svg+xml');
    assert.equal(copied.doc.seats.length, f3.doc.seats.length);

    // 층 삭제
    assert.equal((await call('DELETE', `/api/floorplans/${copied.id}`)).status, 200);
    assert.equal((await call('GET', `/api/projects/${q.id}/floorplans`)).data.floorplans.length, 1);
  });
});
