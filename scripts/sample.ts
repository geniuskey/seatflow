/**
 * 시연용 데이터 만들기.
 *
 *   node scripts/sample.ts                       → sample-배치표-300명.xlsx (업로드용 배치표)
 *   node scripts/sample.ts 600                   → 600명
 *   node scripts/sample.ts 300 --project 2026-12-12
 *                                                → 데이터 DB에 시연 프로젝트(배치표·적치 공간·엘리베이터 포함)를 바로 만든다
 *
 * 이름·부서는 가상의 값이다.
 */
import { writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { openDb } from '../server/db.ts';
import { employeesWorkbook } from '../server/excel.ts';
import { Repo } from '../server/repo.ts';
import { sampleAreas, sampleEmployees, sampleResources } from './sampleData.ts';
import { floorId, generateDoc } from '../shared/floorplan.ts';
import { curSeatRaw, newSeatRaw, seatComplete } from '../shared/seats.ts';
import type { Employee, Seat } from '../shared/types.ts';

const root = resolve(fileURLToPath(new URL('..', import.meta.url)));
const args = process.argv.slice(2);
const n = Number(args.find((a) => /^\d+$/.test(a)) ?? 300);
const pi = args.indexOf('--project');
const rows = sampleEmployees(n, { seed: 7 });

if (pi >= 0) {
  const day = args[pi + 1] && /^\d{4}-\d{2}-\d{2}$/.test(args[pi + 1]) ? args[pi + 1] : new Date(Date.now() + 7 * 86400_000).toISOString().slice(0, 10);
  const dataDir = resolve(process.env.SEATFLOW_DATA ?? join(root, 'data'));
  const db = openDb(join(dataDir, 'seatflow.db'));
  const repo = new Repo(db);
  const p = repo.createProject(`시연: ${day} 자리 이동 (${n}명)`, {
    windows: [
      { start: `${day}T09:00`, end: `${day}T12:00` },
      { start: `${day}T13:00`, end: `${day}T18:00` },
    ],
  });
  repo.importEmployees(p.id, rows, 'replace');
  for (const a of sampleAreas()) repo.saveArea(p.id, a);
  for (const r of sampleResources(day)) repo.saveResource(p.id, r);
  // 층별 도면 초안
  const byFloor = new Map<string, Seat[]>();
  for (const e of repo.listEmployees(p.id))
    for (const s of [curSeatRaw(e), newSeatRaw(e)]) if (seatComplete(s)) byFloor.set(floorId(s.building, s.floor), [...(byFloor.get(floorId(s.building, s.floor)) ?? []), s]);
  for (const seats of byFloor.values()) repo.createFloorPlan(p.id, seats[0].building, seats[0].floor, generateDoc(seats));
  db.close();
  console.log(`프로젝트 #${p.id} "${p.name}"를 만들었습니다 (층 도면 ${byFloor.size}개, ${dataDir}).`);
} else {
  const out = resolve(args.find((a) => a.endsWith('.xlsx')) ?? `sample-배치표-${n}명.xlsx`);
  const emps = rows.map((r, i) => ({ ...r, id: i + 1, token: '' }) as Employee);
  writeFileSync(out, await employeesWorkbook(emps, []));
  console.log(`${out} (${n}명)을 만들었습니다. 배치표 화면의 ‘엑셀 올리기’로 올리세요.`);
}
