import ExcelJS from 'exceljs';
import { KIND_LABEL, locLabel, parseStagingPref, seatLabel } from '../shared/seats.ts';
import { MODE_LABEL, OP_LABEL, planOps, slotUsage, STATUS_LABEL } from '../shared/timeline.ts';
import { fmtDate, fmtDateTime, fmtRange } from '../shared/time.ts';
import type {
  Employee,
  EmployeeInput,
  Issue,
  LiveSnapshot,
  Plan,
  Project,
  Seat,
  SharedResource,
  StagingArea,
} from '../shared/types.ts';
import type { PreparedEmployee } from '../shared/validate.ts';

type Field = keyof EmployeeInput;

const COLUMNS: { field: Field; header: string; width: number; aliases: string[] }[] = [
  { field: 'empNo', header: '사번', width: 12, aliases: ['사원번호', '직원번호', '사번(id)', 'employeeid', 'id'] },
  { field: 'name', header: '이름', width: 10, aliases: ['성명', '직원명', 'name'] },
  { field: 'dept', header: '부서', width: 14, aliases: ['소속', '팀', '부서명', 'department'] },
  { field: 'kindInput', header: '구분', width: 10, aliases: ['이동구분', '유형', '이동유형', 'type'] },
  { field: 'curBuilding', header: '현재 건물', width: 10, aliases: ['기존 건물', '현 건물', '현재건물', '기존건물'] },
  { field: 'curFloor', header: '현재 층', width: 8, aliases: ['기존 층', '현 층', '현재층', '기존층'] },
  { field: 'curZone', header: '현재 구역', width: 9, aliases: ['기존 구역', '현 구역', '현재구역', '기존구역'] },
  { field: 'curNumber', header: '현재 좌석', width: 9, aliases: ['현재 좌석번호', '현재 좌석 번호', '기존 좌석', '기존 좌석번호', '현 좌석', '현재좌석'] },
  { field: 'newBuilding', header: '새 건물', width: 10, aliases: ['신규 건물', '이동 건물', '변경 건물', '새건물'] },
  { field: 'newFloor', header: '새 층', width: 8, aliases: ['신규 층', '이동 층', '변경 층', '새층'] },
  { field: 'newZone', header: '새 구역', width: 9, aliases: ['신규 구역', '이동 구역', '변경 구역', '새구역'] },
  { field: 'newNumber', header: '새 좌석', width: 9, aliases: ['새 좌석번호', '새 좌석 번호', '신규 좌석', '이동 좌석', '변경 좌석', '새좌석'] },
  { field: 'unavailableText', header: '이동 불가 시간', width: 26, aliases: ['이동불가시간', '불가 시간', '이동 불가'] },
  { field: 'mandatoryText', header: '지정 이동 시간', width: 26, aliases: ['지정이동시간', '필수 이동 시간', '이동 지정 시간', '지정 시간'] },
  { field: 'stagingPref', header: '임시 적치', width: 9, aliases: ['임시적치', '적치'] },
  { field: 'note', header: '비고', width: 20, aliases: ['메모', 'note'] },
];

const normHeader = (s: string) => s.replace(/[\s_()\-·]/g, '').toLowerCase();
const HEADER_MAP = new Map<string, Field>();
for (const c of COLUMNS) for (const h of [c.header, ...c.aliases]) HEADER_MAP.set(normHeader(h), c.field);

function cellText(v: ExcelJS.CellValue): string {
  if (v == null) return '';
  if (typeof v === 'string') return v.trim();
  if (typeof v === 'number' || typeof v === 'boolean') return String(v);
  if (v instanceof Date) {
    // exceljs는 셀의 벽시계 시각을 UTC로 돌려준다
    const p = (n: number) => String(n).padStart(2, '0');
    const d = `${v.getUTCFullYear()}-${p(v.getUTCMonth() + 1)}-${p(v.getUTCDate())}`;
    return v.getUTCHours() || v.getUTCMinutes() ? `${d} ${p(v.getUTCHours())}:${p(v.getUTCMinutes())}` : d;
  }
  if (typeof v === 'object') {
    const o = v as unknown as Record<string, unknown>;
    if (Array.isArray(o.richText)) return (o.richText as { text: string }[]).map((t) => t.text).join('').trim();
    if ('result' in o) return cellText(o.result as ExcelJS.CellValue);
    if ('text' in o) return String(o.text ?? '').trim();
    if ('error' in o) return '';
  }
  return String(v).trim();
}

export interface ParsedWorkbook {
  rows: Partial<EmployeeInput>[];
  emptySeats: Seat[] | null;
  sheetName: string;
  headerRow: number;
  ignoredHeaders: string[];
  missingHeaders: string[];
}

export class ExcelError extends Error {}

export async function parseWorkbook(buf: Buffer): Promise<ParsedWorkbook> {
  const wb = new ExcelJS.Workbook();
  try {
    await wb.xlsx.load(buf as unknown as ArrayBuffer);
  } catch {
    throw new ExcelError('엑셀(.xlsx) 파일을 읽을 수 없습니다.');
  }
  const sheets = wb.worksheets;
  if (!sheets.length) throw new ExcelError('시트가 없습니다.');
  const ws = sheets.find((s) => s.name.replace(/\s/g, '') === '배치표') ?? sheets.find((s) => !/빈\s*좌석|안내/.test(s.name)) ?? sheets[0];

  // 머리글 행 찾기: 처음 15행 중 알아보는 열이 가장 많은 행
  let headerRow = 0;
  let best = 0;
  for (let r = 1; r <= Math.min(15, ws.rowCount); r++) {
    const row = ws.getRow(r);
    let hits = 0;
    row.eachCell((c) => {
      if (HEADER_MAP.has(normHeader(cellText(c.value)))) hits++;
    });
    if (hits > best) {
      best = hits;
      headerRow = r;
    }
  }
  if (best < 3) throw new ExcelError(`'${ws.name}' 시트에서 머리글(사번, 이름, 현재 건물 …)을 찾지 못했습니다. 양식을 내려받아 사용하세요.`);
  const colField = new Map<number, Field>();
  const ignoredHeaders: string[] = [];
  ws.getRow(headerRow).eachCell((c, col) => {
    const h = cellText(c.value);
    const f = HEADER_MAP.get(normHeader(h));
    if (f && ![...colField.values()].includes(f)) colField.set(col, f);
    else if (h) ignoredHeaders.push(h);
  });
  const present = new Set(colField.values());
  const missingHeaders = COLUMNS.filter((c) => ['empNo', 'name', 'curBuilding', 'curFloor', 'curZone', 'curNumber', 'newBuilding', 'newFloor', 'newZone', 'newNumber'].includes(c.field) && !present.has(c.field)).map((c) => c.header);

  const rows: Partial<EmployeeInput>[] = [];
  for (let r = headerRow + 1; r <= ws.rowCount; r++) {
    const row = ws.getRow(r);
    const rec: Partial<EmployeeInput> = { rowNo: r };
    let any = false;
    for (const [col, f] of colField) {
      const t = cellText(row.getCell(col).value);
      if (t) any = true;
      if (f === 'stagingPref') rec.stagingPref = parseStagingPref(t) ?? 'auto';
      else (rec as Record<string, unknown>)[f] = t;
    }
    if (any) rows.push(rec);
  }
  if (rows.length > 20000) throw new ExcelError('한 번에 2만 행까지 올릴 수 있습니다.');

  let emptySeats: Seat[] | null = null;
  const es = sheets.find((s) => /빈\s*좌석/.test(s.name));
  if (es) {
    emptySeats = [];
    let hr = 0;
    for (let r = 1; r <= Math.min(10, es.rowCount); r++) {
      const vals = (es.getRow(r).values as ExcelJS.CellValue[]).map((v) => cellText(v));
      if (vals.some((v) => /건물/.test(v))) {
        hr = r;
        break;
      }
    }
    const cols: Record<string, number> = {};
    if (hr)
      es.getRow(hr).eachCell((c, col) => {
        const h = normHeader(cellText(c.value));
        if (/건물/.test(h)) cols.building = col;
        else if (/층/.test(h)) cols.floor = col;
        else if (/구역/.test(h)) cols.zone = col;
        else if (/좌석|번호/.test(h)) cols.number = col;
      });
    if (hr && cols.building && cols.floor && cols.zone && cols.number) {
      for (let r = hr + 1; r <= es.rowCount; r++) {
        const row = es.getRow(r);
        const seat = {
          building: cellText(row.getCell(cols.building).value),
          floor: cellText(row.getCell(cols.floor).value),
          zone: cellText(row.getCell(cols.zone).value),
          number: cellText(row.getCell(cols.number).value),
        };
        if (seat.building || seat.number) emptySeats.push(seat);
      }
    }
  }
  return { rows, emptySeats, sheetName: ws.name, headerRow, ignoredHeaders, missingHeaders };
}

function styleHeader(ws: ExcelJS.Worksheet, row = 1) {
  const r = ws.getRow(row);
  r.font = { bold: true };
  r.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFEEF2F7' } };
  r.alignment = { vertical: 'middle' };
  ws.views = [{ state: 'frozen', ySplit: row }];
}

async function toBuffer(wb: ExcelJS.Workbook): Promise<Buffer> {
  return Buffer.from(await wb.xlsx.writeBuffer());
}

export async function templateWorkbook(project: Project): Promise<Buffer> {
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet('배치표');
  ws.columns = COLUMNS.map((c) => ({ header: c.header, key: c.field, width: c.width }));
  styleHeader(ws);
  const day = project.settings.windows[0]?.start.slice(0, 10) ?? '2026-12-12';
  ws.addRow({ empNo: 'S1001', name: '홍길동', dept: '플랫폼개발팀', kindInput: '이동', curBuilding: '본관', curFloor: '3', curZone: 'A', curNumber: '12', newBuilding: '본관', newFloor: '5', newZone: 'C', newNumber: '4', unavailableText: '12:00~13:00', mandatoryText: '' });
  ws.addRow({ empNo: 'S1002', name: '김철수', dept: '데이터팀', kindInput: '', curBuilding: '본관', curFloor: '5', curZone: 'C', curNumber: '4', newBuilding: '별관', newFloor: '2', newZone: 'B', newNumber: '7', mandatoryText: `${day} 10:00~11:00` });
  ws.addRow({ empNo: 'S1003', name: '이영희', dept: '데이터팀', kindInput: '신규', newBuilding: '본관', newFloor: '3', newZone: 'A', newNumber: '12' });
  ws.addRow({ empNo: 'S1004', name: '박민수', dept: '재무팀', kindInput: '유지', curBuilding: '본관', curFloor: '3', curZone: 'A', curNumber: '13' });
  for (let r = 2; r <= 500; r++) {
    ws.getCell(r, 4).dataValidation = { type: 'list', allowBlank: true, formulae: ['"이동,신규,비움,유지"'] };
    ws.getCell(r, 15).dataValidation = { type: 'list', allowBlank: true, formulae: ['"지정,불가"'] };
  }
  const es = wb.addWorksheet('빈좌석');
  es.columns = [
    { header: '건물', key: 'building', width: 10 },
    { header: '층', key: 'floor', width: 8 },
    { header: '구역', key: 'zone', width: 8 },
    { header: '좌석', key: 'number', width: 8 },
  ];
  styleHeader(es);
  es.addRow({ building: '별관', floor: '2', zone: 'B', number: '7' });
  const guide = wb.addWorksheet('작성 안내');
  guide.getColumn(1).width = 110;
  [
    'SeatFlow 배치표 작성 안내',
    '',
    '· 한 행에 직원 한 명. 사번과 이름은 필수입니다.',
    '· 좌석은 건물·층·구역·좌석 네 칸을 모두 채워야 합니다. 층은 3, 3F, 3층 모두 같은 층으로 봅니다.',
    '· 구분을 비우면 좌석 정보로 판단합니다: 현재·새 좌석이 다르면 이동, 현재 좌석만 있으면 비움, 새 좌석만 있으면 신규, 같으면 유지.',
    '· 이동하지 않는 직원도 넣어 주세요(구분: 유지). 그 자리가 다른 사람의 새 좌석으로 잡혀 있으면 오류로 알려 드립니다.',
    '· 이동 불가 시간 / 지정 이동 시간: "2026-12-12 10:00~11:00" 또는 "12:00~13:00"(날짜 생략 시 모든 이사일에 적용). 여러 개는 쉼표로 구분합니다.',
    '· 지정 이동 시간을 적으면 그 시간 안에서만 짐을 옮기도록 배정합니다(임시 적치를 거치면 두 번 모두 그 시간 안).',
    '· 임시 적치: "지정"이면 반드시 임시 적치 공간을 거치고, "불가"면 임시 적치 대상에서 뺍니다. 비우면 필요할 때만 자동으로 정합니다.',
    '· 빈좌석 시트: 처음부터 비어 있는 좌석 목록(선택). 목록을 올리면, 목록에 없고 현재 사용자도 없는 새 좌석을 경고로 알려 드립니다.',
  ].forEach((t, i) => {
    guide.getCell(i + 1, 1).value = t;
    if (i === 0) guide.getCell(1, 1).font = { bold: true, size: 14 };
  });
  return toBuffer(wb);
}

export async function employeesWorkbook(employees: Employee[], issues: Issue[]): Promise<Buffer> {
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet('배치표');
  ws.columns = [...COLUMNS.map((c) => ({ header: c.header, key: c.field, width: c.width })), { header: '문제', key: 'issues', width: 60 }];
  styleHeader(ws);
  const byEmp = new Map<number, string[]>();
  for (const i of issues) for (const id of i.employeeIds) byEmp.set(id, [...(byEmp.get(id) ?? []), `[${i.severity === 'error' ? '오류' : '경고'}] ${i.message}`]);
  for (const e of employees) {
    const row = ws.addRow({ ...e, stagingPref: e.stagingPref === 'force' ? '지정' : e.stagingPref === 'forbid' ? '불가' : '', issues: (byEmp.get(e.id) ?? []).join('\n') });
    if (byEmp.has(e.id)) row.getCell('issues').font = { color: { argb: 'FFB42318' } };
  }
  return toBuffer(wb);
}

export async function linksWorkbook(employees: Employee[], baseUrl: string): Promise<Buffer> {
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet('직원 안내 링크');
  ws.columns = [
    { header: '사번', key: 'empNo', width: 12 },
    { header: '이름', key: 'name', width: 10 },
    { header: '부서', key: 'dept', width: 14 },
    { header: '개인 안내 링크', key: 'link', width: 70 },
  ];
  styleHeader(ws);
  for (const e of employees) ws.addRow({ empNo: e.empNo, name: e.name, dept: e.dept, link: `${baseUrl}/e/${e.token}` });
  ws.addRow({});
  ws.addRow({ empNo: '※ 링크는 본인에게만 전달하세요. 링크를 가진 사람은 그 직원의 안내 화면을 보고 상태를 표시할 수 있습니다.' });
  return toBuffer(wb);
}

export interface PlanExportInput {
  project: Project;
  plan: Plan;
  employees: Employee[];
  prepared: PreparedEmployee[];
  areas: StagingArea[];
  resources: SharedResource[];
  live: LiveSnapshot | null;
}

export async function planWorkbook(x: PlanExportInput): Promise<Buffer> {
  const { project, plan, areas, resources } = x;
  const tz = project.settings.timezone;
  const emp = new Map(x.employees.map((e) => [e.id, e]));
  const prep = new Map(x.prepared.map((p) => [p.emp.id, p]));
  const area = new Map(areas.map((a) => [a.id, a]));
  const live = new Map((x.live?.employees ?? []).map((l) => [l.employeeId, l]));
  const name = (id: number | null) => (id === null ? '' : (emp.get(id)?.name ?? `직원 ${id}`));
  const multiDay = new Set(plan.items.flatMap((i) => [i.vacateStart, i.moveInStart]).filter((t): t is number => t !== null).map((t) => fmtDate(t, tz))).size > 1;
  const range = (s: number | null, e: number | null) => fmtRange(s, e, tz, multiDay);
  const wb = new ExcelJS.Workbook();
  wb.created = new Date();

  const sum = wb.addWorksheet('요약');
  sum.columns = [
    { header: '항목', key: 'k', width: 24 },
    { header: '값', key: 'v', width: 50 },
  ];
  styleHeader(sum);
  const m = plan.metrics;
  const statusLabel = plan.status === 'active' ? '확정' : plan.status === 'draft' ? '초안(미확정)' : '보관';
  [
    ['이사', project.name],
    ['계획', `v${plan.version} ${statusLabel} · ${plan.label}`],
    ['확정 시각', plan.confirmedAt ? fmtDateTime(plan.confirmedAt, tz) : '-'],
    ['대상 인원', m.participants],
    ['배정 완료', m.scheduled],
    ['배정 불가', m.blocked],
    ['두 번 옮기는 인원(임시 적치)', m.staged],
    ['순환 대기', m.cycles],
    ['시작', m.startAt ? fmtDateTime(m.startAt, tz) : '-'],
    ['전체 종료', m.endAt ? fmtDateTime(m.endAt, tz) : '-'],
    ['개인 최대 적치 대기(분)', m.maxWaitMinutes],
    ['시간대 단위(분)', m.slotMinutes],
    ['내려받은 시각', fmtDateTime(Date.now(), tz)],
  ].forEach(([k, v]) => sum.addRow({ k, v }));

  const tl = wb.addWorksheet('시간대별 이동표');
  tl.columns = [
    { header: '시간대', key: 'slot', width: multiDay ? 20 : 13 },
    { header: '순서', key: 'seq', width: 6 },
    { header: '작업', key: 'op', width: 14 },
    { header: '사번', key: 'empNo', width: 12 },
    { header: '이름', key: 'name', width: 10 },
    { header: '부서', key: 'dept', width: 14 },
    { header: '출발', key: 'from', width: 22 },
    { header: '도착', key: 'to', width: 22 },
    { header: '선행 조건', key: 'pre', width: 34 },
    { header: '현재 상태', key: 'status', width: 12 },
  ];
  styleHeader(tl);
  let lastSlot = -1;
  for (const op of planOps(plan.items)) {
    const e = emp.get(op.employeeId);
    const a = op.stagingAreaId !== null ? area.get(op.stagingAreaId) : undefined;
    const from = op.type === 'arrive' ? '외부' : op.type === 'fromStaging' ? (a ? locLabel(a) : '임시 적치') : seatLabel(op.from);
    const to = op.type === 'leave' ? '반출' : op.type === 'toStaging' ? (a ? locLabel(a) : '임시 적치') : seatLabel(op.to);
    const l = live.get(op.employeeId);
    const row = tl.addRow({
      slot: range(op.start, op.end),
      seq: op.seq,
      op: OP_LABEL[op.type],
      empNo: e?.empNo ?? '',
      name: e?.name ?? '',
      dept: e?.dept ?? '',
      from,
      to,
      pre: op.waitsForId ? `${name(op.waitsForId)}의 기존 자리 비움 확인 후` : '',
      status: l ? STATUS_LABEL[l.status] : '',
    });
    if (op.start !== lastSlot) {
      row.border = { top: { style: 'thin', color: { argb: 'FF9AA4B2' } } };
      lastSlot = op.start;
    }
  }

  const pe = wb.addWorksheet('직원별 일정');
  pe.columns = [
    { header: '순서', key: 'seq', width: 6 },
    { header: '사번', key: 'empNo', width: 12 },
    { header: '이름', key: 'name', width: 10 },
    { header: '부서', key: 'dept', width: 14 },
    { header: '구분', key: 'kind', width: 9 },
    { header: '현재 좌석', key: 'cur', width: 20 },
    { header: '새 좌석', key: 'next', width: 20 },
    { header: '방식', key: 'mode', width: 14 },
    { header: '기존 좌석 비움 예정', key: 'vacate', width: multiDay ? 20 : 14 },
    { header: '새 좌석 이동 가능 예정', key: 'movein', width: multiDay ? 20 : 14 },
    { header: '임시 적치 위치', key: 'staging', width: 20 },
    { header: '적치 대기(분)', key: 'wait', width: 10 },
    { header: '먼저 비워야 하는 직원', key: 'blocker', width: 14 },
    { header: '현재 상태', key: 'status', width: 12 },
    { header: '배정 불가 사유', key: 'reason', width: 60 },
  ];
  styleHeader(pe);
  const items = [...plan.items].sort((a, b) => (a.seq || 1e9) - (b.seq || 1e9));
  for (const it of items) {
    const e = emp.get(it.employeeId);
    const p = prep.get(it.employeeId);
    const a = it.stagingAreaId !== null ? area.get(it.stagingAreaId) : undefined;
    const l = live.get(it.employeeId);
    const row = pe.addRow({
      seq: it.seq || '',
      empNo: e?.empNo ?? '',
      name: e?.name ?? '',
      dept: e?.dept ?? '',
      kind: p?.kind ? KIND_LABEL[p.kind] : '',
      cur: seatLabel(it.from),
      next: seatLabel(it.to),
      mode: MODE_LABEL[it.mode],
      vacate: range(it.vacateStart, it.vacateEnd),
      movein: range(it.moveInStart, it.moveInEnd),
      staging: a ? locLabel(a) : '',
      wait: it.mode === 'staged' && it.vacateStart !== null && it.moveInStart !== null ? Math.round((it.moveInStart - it.vacateStart) / 60000) : '',
      blocker: name(it.blockerId),
      status: l ? STATUS_LABEL[l.status] : '',
      reason: it.reason ?? '',
    });
    if (it.mode === 'blocked') row.font = { color: { argb: 'FFB42318' } };
  }
  // 이동하지 않는 직원도 참고로
  for (const p of x.prepared.filter((q) => q.kind === 'stay'))
    pe.addRow({ empNo: p.emp.empNo, name: p.emp.name, dept: p.emp.dept, kind: '유지', cur: seatLabel(p.cur), next: seatLabel(p.cur), mode: '이동 없음' });

  if (plan.items.some((i) => i.mode === 'staged')) {
    const st = wb.addWorksheet('임시 적치');
    st.columns = [
      { header: '적치 공간', key: 'area', width: 22 },
      { header: '사번', key: 'empNo', width: 12 },
      { header: '이름', key: 'name', width: 10 },
      { header: '반입(기존 자리 비움)', key: 'in', width: 18 },
      { header: '반출(새 자리로)', key: 'out', width: 18 },
      { header: '점유(분)', key: 'min', width: 10 },
    ];
    styleHeader(st);
    for (const it of plan.items.filter((i) => i.mode === 'staged').sort((a, b) => (a.vacateStart ?? 0) - (b.vacateStart ?? 0))) {
      const a = it.stagingAreaId !== null ? area.get(it.stagingAreaId) : undefined;
      st.addRow({
        area: a ? locLabel(a) : '',
        empNo: emp.get(it.employeeId)?.empNo,
        name: name(it.employeeId),
        in: range(it.vacateStart, it.vacateEnd),
        out: range(it.moveInStart, it.moveInEnd),
        min: it.vacateStart !== null && it.moveInEnd !== null ? Math.round((it.moveInEnd - it.vacateStart) / 60000) : '',
      });
    }
  }

  if (resources.length || areas.length) {
    const us = wb.addWorksheet('자원 사용');
    us.columns = [
      { header: '시간대', key: 'slot', width: multiDay ? 20 : 13 },
      { header: '작업 수', key: 'ops', width: 8 },
      ...resources.map((r) => ({ header: `${r.name} (사용/한도)`, key: `r${r.id}`, width: 22 })),
      ...areas.map((a) => ({ header: `${a.name} (점유/수용)`, key: `a${a.id}`, width: 22 })),
    ];
    styleHeader(us);
    for (const u of slotUsage(plan, project.settings, areas, resources)) {
      if (!u.ops && !u.staging.some((s) => s.used)) continue;
      const row: Record<string, unknown> = { slot: range(u.slot.start, u.slot.end), ops: u.ops };
      u.resources.forEach((r) => (row[`r${r.id}`] = `${r.used} / ${r.cap}`));
      u.staging.forEach((s) => (row[`a${s.id}`] = `${s.used} / ${s.cap}`));
      us.addRow(row);
    }
  }

  const blocked = plan.items.filter((i) => i.mode === 'blocked');
  if (blocked.length) {
    const bl = wb.addWorksheet('배정 불가');
    bl.columns = [
      { header: '사번', key: 'empNo', width: 12 },
      { header: '이름', key: 'name', width: 10 },
      { header: '현재 좌석', key: 'cur', width: 20 },
      { header: '새 좌석', key: 'next', width: 20 },
      { header: '사유', key: 'reason', width: 80 },
      { header: '근본 원인 직원', key: 'root', width: 14 },
    ];
    styleHeader(bl);
    for (const it of blocked)
      bl.addRow({ empNo: emp.get(it.employeeId)?.empNo, name: name(it.employeeId), cur: seatLabel(it.from), next: seatLabel(it.to), reason: it.reason, root: name(it.rootId) });
  }
  return toBuffer(wb);
}
