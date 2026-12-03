import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import ExcelJS from 'exceljs';
import { sampleEmployees } from '../scripts/sampleData.ts';
import { createApp, type App } from '../server/app.ts';
import { openDb } from '../server/db.ts';
import { epochToLocal, localToEpoch } from '../shared/time.ts';
import type { Plan } from '../shared/types.ts';

const DAY = '2026-12-12';
let server: Server;
let app: App;
let base = '';
let dir = '';
let cookie = '';

async function call(method: string, path: string, body?: unknown, opts: { raw?: Buffer; cookie?: string | null } = {}) {
  const headers: Record<string, string> = { 'x-seatflow': '1' };
  const ck = opts.cookie === undefined ? cookie : opts.cookie;
  if (ck) headers.cookie = ck;
  let payload: BodyInit | undefined;
  if (opts.raw) {
    payload = new Uint8Array(opts.raw);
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

async function sampleXlsx(n: number): Promise<Buffer> {
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet('배치표');
  ws.addRow(['직원 자리 이동 배치표']); // 제목 행 → 머리글은 2행
  ws.addRow(['사번', '이름', '부서', '구분', '현재 건물', '현재 층', '현재 구역', '현재 좌석', '새 건물', '새 층', '새 구역', '새 좌석', '이동 불가 시간', '지정 이동 시간', '임시 적치', '비고']);
  const list = sampleEmployees(n, { seed: 5 });
  for (const e of list)
    ws.addRow([e.empNo, e.name, e.dept, e.kindInput, e.curBuilding, e.curFloor ? Number(e.curFloor) : '', e.curZone, e.curNumber ? Number(e.curNumber) : '', e.newBuilding, e.newFloor ? `${e.newFloor}F` : '', e.newZone, e.newNumber, e.unavailableText, e.mandatoryText, '', '']);
  // 일부러 넣은 문제: 사번 중복, 같은 새 좌석, 좌석 정보 누락
  const mover = list.find((e) => !e.kindInput && e.curBuilding && e.newBuilding)!;
  ws.addRow([list[0].empNo, '중복직원', '테스트팀', '', '별관', 9, 'Z', 1, '별관', 9, 'Z', 2]);
  ws.addRow(['X0001', '좌석충돌', '테스트팀', '', '별관', 9, 'Z', 3, mover.newBuilding, mover.newFloor, mover.newZone, mover.newNumber]);
  ws.addRow(['X0002', '누락', '테스트팀', '', '별관', 9, '', 4, '별관', 9, 'Z', 5]);
  return Buffer.from(await wb.xlsx.writeBuffer());
}

describe('API 전체 흐름', () => {
  before(async () => {
    dir = mkdtempSync(join(tmpdir(), 'seatflow-'));
    process.env.SEATFLOW_ADMIN_PASSWORD = 'admin-pass-1';
    process.env.SEATFLOW_STAFF_PASSWORD = 'staff-pass-1';
    app = createApp({ db: openDb(':memory:'), dataDir: dir });
    server = createServer(app.handle);
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const addr = server.address();
    base = `http://127.0.0.1:${typeof addr === 'object' && addr ? addr.port : 0}`;
  });
  after(() => {
    app.hub.close();
    server.close();
    rmSync(dir, { recursive: true, force: true });
    delete process.env.SEATFLOW_ADMIN_PASSWORD;
    delete process.env.SEATFLOW_STAFF_PASSWORD;
  });

  it('로그인과 권한', async () => {
    assert.equal((await call('GET', '/api/projects', undefined, { cookie: null })).status, 401);
    assert.equal((await call('POST', '/api/login', { role: 'admin', password: 'wrong' })).status, 401);
    const staff = await call('POST', '/api/login', { role: 'staff', password: 'staff-pass-1' });
    assert.equal(staff.status, 200);
    const staffCookie = staff.res.headers.get('set-cookie')!.split(';')[0];
    assert.equal((await call('GET', '/api/projects', undefined, { cookie: staffCookie })).status, 200);
    assert.equal((await call('POST', '/api/projects', { name: 'x' }, { cookie: staffCookie })).status, 403);
    const admin = await call('POST', '/api/login', { role: 'admin', password: 'admin-pass-1' });
    cookie = admin.res.headers.get('set-cookie')!.split(';')[0];
    // 사용자 정의 머리글 없는 변경 요청은 거부
    const res = await fetch(base + '/api/projects', { method: 'POST', headers: { cookie, 'content-type': 'application/json' }, body: '{"name":"x"}' });
    assert.equal(res.status, 403);
  });

  let pid = 0;
  let plan: Plan;

  it('수백 명 배치표 등록 → 충돌 표시 → 수정 → 계획 확정', async () => {
    const created = await call('POST', '/api/projects', {
      name: '2026 겨울 자리 이동',
      settings: { slotMinutes: 15, graceMinutes: 5, windows: [{ start: `${DAY}T09:00`, end: `${DAY}T12:00` }, { start: `${DAY}T13:00`, end: `${DAY}T18:00` }] },
    });
    assert.equal(created.status, 200);
    pid = created.data.project.id;
    for (const a of [
      { name: '본관 5층 창고', building: '본관', floor: '5', zone: '창고', capacity: 6 },
      { name: '별관 3층 회의실', building: '별관', floor: '3', zone: '', capacity: 4 },
    ])
      assert.equal((await call('POST', `/api/projects/${pid}/areas`, a)).status, 200);
    const res1 = await call('POST', `/api/projects/${pid}/resources`, {
      name: '본관 화물 엘리베이터',
      building: '본관',
      appliesTo: 'cross_floor',
      capacity: 8,
      windows: [{ start: `${DAY}T12:00`, end: `${DAY}T13:00`, capacity: 2 }],
    });
    assert.equal(res1.status, 200);
    await call('POST', `/api/projects/${pid}/resources`, { name: '별관 엘리베이터', building: '별관', appliesTo: 'cross_floor', capacity: 5 });

    const tpl = await call('GET', `/api/projects/${pid}/template.xlsx`);
    assert.equal(tpl.status, 200);
    assert.ok((tpl.data as Buffer).length > 1000);

    const imp = await call('POST', `/api/projects/${pid}/import?mode=replace`, undefined, { raw: await sampleXlsx(320) });
    assert.equal(imp.status, 200, JSON.stringify(imp.data));
    assert.equal(imp.data.inserted, 323);
    assert.equal(imp.data.headerRow, 2);
    assert.ok(imp.data.errorCount >= 3);

    const emps = await call('GET', `/api/projects/${pid}/employees`);
    const codes = emps.data.issues.map((i: { code: string }) => i.code);
    for (const c of ['DUP_EMP_NO', 'DUP_NEW_SEAT', 'SEAT_PARTIAL']) assert.ok(codes.includes(c), c);
    const dup = emps.data.issues.find((i: { code: string }) => i.code === 'DUP_EMP_NO');
    assert.ok(dup.rowNos.includes(323) || dup.rowNos.includes(324), `행 번호 표시: ${dup.rowNos}`);
    // 층 '5'와 '5F', 좌석 숫자/문자 혼용도 같은 좌석으로 본다 → 그 밖의 오류는 없어야 함
    assert.equal(emps.data.errorCount, 3, JSON.stringify(emps.data.issues.filter((i: { severity: string }) => i.severity === 'error')));

    // 오류가 있으면 계획 생성 불가
    const blocked = await call('POST', `/api/projects/${pid}/plans`, {});
    assert.equal(blocked.status, 422);

    // 수정
    const list = emps.data.employees as { id: number; name: string }[];
    const byName = (n: string) => list.find((e) => e.name === n)!;
    await call('PATCH', `/api/projects/${pid}/employees/${byName('중복직원').id}`, { empNo: 'X0009' });
    await call('PATCH', `/api/projects/${pid}/employees/${byName('좌석충돌').id}`, { newBuilding: '별관', newFloor: '9', newZone: 'Z', newNumber: '30' });
    await call('PATCH', `/api/projects/${pid}/employees/${byName('누락').id}`, { curZone: 'Z' });
    const emps2 = await call('GET', `/api/projects/${pid}/employees`);
    assert.equal(emps2.data.errorCount, 0, JSON.stringify(emps2.data.issues));

    const gen = await call('POST', `/api/projects/${pid}/plans`, {});
    assert.equal(gen.status, 200, JSON.stringify(gen.data).slice(0, 500));
    plan = gen.data.plan;
    assert.equal(plan.status, 'draft');
    assert.equal(plan.metrics.participants > 290, true);
    assert.deepEqual(gen.data.violations, []);
    assert.equal(gen.data.stale, false);

    // 일부 고정 후 재계산
    const someone = plan.items.find((i) => i.mode === 'direct' && i.kind === 'move')!;
    const pinned = await call('PATCH', `/api/plans/${plan.id}/items/${someone.employeeId}`, { pinned: true });
    assert.equal(pinned.status, 200);
    const re = await call('POST', `/api/projects/${pid}/plans`, { basePlanId: plan.id, keepPins: true });
    assert.equal(re.status, 200);
    const reItem = (re.data.plan as Plan).items.find((i) => i.employeeId === someone.employeeId)!;
    assert.equal(reItem.pinned, true);
    assert.equal(reItem.vacateStart, someone.vacateStart);
    plan = re.data.plan;

    const conf = await call('POST', `/api/plans/${plan.id}/confirm`, { force: true });
    assert.equal(conf.status, 200, JSON.stringify(conf.data).slice(0, 300));
    assert.equal(conf.data.plan.status, 'active');

    const xlsx = await call('GET', `/api/plans/${plan.id}/export.xlsx`);
    assert.equal(xlsx.status, 200);
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(new Uint8Array(xlsx.data as Buffer) as unknown as ArrayBuffer);
    assert.ok(wb.getWorksheet('시간대별 이동표')!.rowCount > 290);
    assert.ok(wb.getWorksheet('직원별 일정'));
  });

  it('직원 안내 화면과 당일 상태, 20분 지연 재조정', async () => {
    // 리허설 모드로 가상 시각 사용
    await call('PATCH', `/api/projects/${pid}`, { settings: { rehearsal: true } });
    const clock = await call('POST', `/api/projects/${pid}/clock`, { set: `${DAY}T09:20` });
    assert.equal(clock.status, 200);
    assert.equal(clock.data.local, `${DAY}T09:20`);

    const links = await call('GET', `/api/projects/${pid}/links.xlsx`);
    assert.equal(links.status, 200);
    const emps = (await call('GET', `/api/projects/${pid}/employees`)).data.employees as { id: number; token: string; name: string }[];
    const tokenOf = new Map(emps.map((e) => [e.id, e.token]));

    // 첫 시간대(09:00)에 비우기로 되어 있고, 그 자리를 09:15에 받을 사람이 있는 사슬
    const t0900 = localToEpoch(`${DAY}T09:00`, 'Asia/Seoul');
    const t0915 = localToEpoch(`${DAY}T09:15`, 'Asia/Seoul');
    const first = plan.items.find(
      (i) => i.vacateStart === t0900 && i.mode === 'direct' && plan.items.some((j) => j.blockerId === i.employeeId && j.mode === 'direct' && j.moveInStart === t0915),
    )!;
    assert.ok(first, '09:00 → 09:15 사슬이 있어야 함');
    const next = plan.items.find((j) => j.blockerId === first.employeeId)!;
    let live = (await call('GET', `/api/projects/${pid}/live`)).data;
    const st = (id: number) => live.snapshot.employees.find((x: { employeeId: number }) => x.employeeId === id);
    assert.equal(st(first.employeeId).status, 'delayed');
    assert.equal(st(next.employeeId).status, 'waiting');
    const d = live.snapshot.delays.find((x: { employeeId: number }) => x.employeeId === first.employeeId);
    assert.ok(d.affectedIds.includes(next.employeeId));

    // 직원 본인 화면
    const me = await call('GET', `/api/e/${tokenOf.get(next.employeeId)}`, undefined, { cookie: null });
    assert.equal(me.status, 200);
    assert.equal(me.data.live.status, 'waiting');
    assert.equal(me.data.item.employeeId, next.employeeId);
    assert.equal((await call('GET', '/api/e/not-a-valid-token-123', undefined, { cookie: null })).status, 404);

    // 20분 지연 재조정
    const rp = await call('POST', `/api/projects/${pid}/replan-delay`, { delays: [{ employeeId: first.employeeId, minutes: 20 }] });
    assert.equal(rp.status, 200, JSON.stringify(rp.data).slice(0, 300));
    assert.ok(rp.data.affectedIds.includes(next.employeeId));
    const changedIds = rp.data.changes.map((c: { employeeId: number }) => c.employeeId);
    assert.ok(changedIds.includes(first.employeeId));
    assert.ok(changedIds.length < plan.items.length / 4, `영향 범위만 변경: ${changedIds.length}`);
    assert.deepEqual(rp.data.violations, []);
    const conf = await call('POST', `/api/plans/${rp.data.plan.id}/confirm`, { force: true });
    assert.equal(conf.status, 200, JSON.stringify(conf.data).slice(0, 300));

    // 직원 화면에 새 일정 반영
    const me2 = await call('GET', `/api/e/${tokenOf.get(next.employeeId)}`, undefined, { cookie: null });
    assert.equal(me2.data.plan.version, conf.data.plan.version);
    assert.ok(me2.data.item.moveInStart > next.moveInStart!);

    // 지연 직원이 자리를 비움 → 다음 직원 이동 가능(시각 도달 후)
    assert.equal((await call('POST', `/api/e/${tokenOf.get(first.employeeId)}/progress`, { field: 'vacated', value: true }, { cookie: null })).status, 200);
    const newMoveIn = me2.data.item.moveInStart as number;
    await call('POST', `/api/projects/${pid}/clock`, { set: epochToLocal(newMoveIn + 60_000, 'Asia/Seoul') });
    live = (await call('GET', `/api/projects/${pid}/live`)).data;
    assert.equal(st(next.employeeId).status, 'ready');
    // 현장 담당자가 대신 기록
    const staff = await call('POST', '/api/login', { role: 'staff', password: 'staff-pass-1' });
    const staffCookie = staff.res.headers.get('set-cookie')!.split(';')[0];
    const rec = await call('POST', `/api/projects/${pid}/progress/${next.employeeId}`, { field: 'movedIn', value: true, by: '김현장' }, { cookie: staffCookie });
    assert.equal(rec.status, 200);
    assert.equal(rec.data.snapshot.employees.find((x: { employeeId: number }) => x.employeeId === next.employeeId).status, 'done');
    const log = await call('GET', `/api/projects/${pid}/progress/${next.employeeId}/log`, undefined, { cookie: staffCookie });
    assert.equal(log.data.log[0].actor, '현장 담당자:김현장');
  });
});
