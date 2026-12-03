import type { IncomingMessage, ServerResponse } from 'node:http';
import { computeLive, progressState } from '../shared/live.ts';
import { assignSeq, checkPlan, diffPlans, generatePlan, planMetrics, PlanningError, type PlanningData } from '../shared/planning.ts';
import { cleanDoc, DocError, floorId, generateDoc, planSeats, seatRenames, type FloorPlan, type FloorPlanDoc } from '../shared/floorplan.ts';
import { curSeatRaw, newSeatRaw, norm, seatComplete, seatKey, seatLabel } from '../shared/seats.ts';
import { buildSlots } from '../shared/slots.ts';
import { slotUsage } from '../shared/timeline.ts';
import { epochToLocal, fmtDate, isLocalDateTime, localToEpoch } from '../shared/time.ts';
import type {
  CapacityWindow,
  DelayInput,
  Employee,
  EmployeeInput,
  Plan,
  PlanItem,
  Project,
  ProjectSettings,
  Seat,
  SharedResource,
  StagingArea,
  TimeWindow,
} from '../shared/types.ts';
import { validateEmployees } from '../shared/validate.ts';
import { Auth, ROLE_LABEL, type Role } from './auth.ts';
import { tx, type Db } from './db.ts';
import { Hub } from './events.ts';
import { employeesWorkbook, ExcelError, linksWorkbook, parseWorkbook, planWorkbook, templateWorkbook } from './excel.ts';
import { HttpError, readBody, Router, SECURITY_HEADERS, sendFile, sendJson, serveStatic, type Ctx, type Need, XLSX } from './http.ts';
import { DEFAULT_SETTINGS, EMPLOYEE_FIELDS, Repo } from './repo.ts';

export interface AppOptions {
  db: Db;
  dataDir: string;
  staticDir?: string;
  publicUrl?: string;
  secureCookie?: boolean;
  log?: (msg: string) => void;
}

export interface App {
  handle(req: IncomingMessage, res: ServerResponse): void;
  repo: Repo;
  auth: Auth;
  hub: Hub;
}

const ROLE_RANK: Record<Need, number> = { public: 0, staff: 1, admin: 2 };

function int(v: string | undefined, what = 'id'): number {
  const n = Number(v);
  if (!Number.isInteger(n) || n <= 0) throw new HttpError(400, `잘못된 ${what}입니다.`);
  return n;
}

function str(v: unknown, max = 200): string {
  return String(v ?? '').slice(0, max);
}

function cleanWindows(list: unknown): TimeWindow[] {
  if (!Array.isArray(list)) throw new HttpError(400, '이사 가능 시간 형식이 잘못되었습니다.');
  return list.map((w: Record<string, unknown>) => {
    const start = str(w?.start).trim();
    const end = str(w?.end).trim();
    if (!isLocalDateTime(start) || !isLocalDateTime(end)) throw new HttpError(400, `시각 형식이 잘못되었습니다: ${start} ~ ${end}`);
    if (end <= start) throw new HttpError(400, `끝 시각이 시작 시각보다 늦어야 합니다: ${start} ~ ${end}`);
    return { start, end };
  });
}

function cleanSettings(cur: ProjectSettings, patch: Record<string, unknown>): ProjectSettings {
  const out = { ...cur };
  if ('timezone' in patch) {
    const tz = str(patch.timezone, 64);
    try {
      new Intl.DateTimeFormat('en-US', { timeZone: tz });
    } catch {
      throw new HttpError(400, `알 수 없는 시간대: ${tz}`);
    }
    out.timezone = tz;
  }
  if ('slotMinutes' in patch) {
    const v = Math.floor(Number(patch.slotMinutes));
    if (!(v >= 5 && v <= 240)) throw new HttpError(400, '시간대 단위는 5~240분이어야 합니다.');
    out.slotMinutes = v;
  }
  if ('graceMinutes' in patch) {
    const v = Math.floor(Number(patch.graceMinutes));
    if (!(v >= 0 && v <= 240)) throw new HttpError(400, '지연 유예는 0~240분이어야 합니다.');
    out.graceMinutes = v;
  }
  if ('windows' in patch) out.windows = cleanWindows(patch.windows);
  if ('rehearsal' in patch) {
    out.rehearsal = !!patch.rehearsal;
    if (!out.rehearsal) out.clockOffsetMs = 0;
  }
  return out;
}

/** 도면 배경으로 받는 이미지 종류 */
function sniffImage(b: Buffer): string | null {
  if (b.length > 8 && b[0] === 0x89 && b.toString('ascii', 1, 4) === 'PNG') return 'image/png';
  if (b.length > 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'image/jpeg';
  if (b.length > 12 && b.toString('ascii', 0, 4) === 'RIFF' && b.toString('ascii', 8, 12) === 'WEBP') return 'image/webp';
  const head = b.subarray(0, 4096).toString('utf8').replace(/^\uFEFF/, '').trimStart();
  if (/^(<\?xml|<svg|<!--|<!DOCTYPE svg)/i.test(head) && /<svg[\s>]/i.test(head)) return 'image/svg+xml';
  return null;
}

/** 설정만 바뀌고 계획 결과에 영향이 없는 변경인지 */
function planningChanged(a: ProjectSettings, b: ProjectSettings): boolean {
  return a.timezone !== b.timezone || a.slotMinutes !== b.slotMinutes || JSON.stringify(a.windows) !== JSON.stringify(b.windows);
}

export function createApp(opts: AppOptions): App {
  const repo = new Repo(opts.db);
  const auth = new Auth(repo, opts.dataDir, { secureCookie: opts.secureCookie, log: opts.log });
  const hub = new Hub();
  const r = new Router();
  const loginFailures = new Map<string, { n: number; until: number }>();

  // ---- 공통
  const project = (pid: number): Project => {
    const p = repo.getProject(pid);
    if (!p) throw new HttpError(404, '이사 프로젝트를 찾을 수 없습니다.');
    return p;
  };
  const nowOf = (p: Project) => Date.now() + (p.settings.rehearsal ? p.settings.clockOffsetMs : 0);
  const data = (p: Project): PlanningData => ({
    project: p,
    employees: repo.listEmployees(p.id),
    areas: repo.listAreas(p.id),
    resources: repo.listResources(p.id),
    emptySeats: repo.listEmptySeats(p.id),
  });
  const planIndex = (pid: number) => {
    const fps = repo.listFloorPlans(pid);
    if (!fps.length) return undefined;
    return { floors: new Set(fps.map((f) => floorId(f.building, f.floor))), keys: new Set(planSeats(fps).map(seatKey)) };
  };
  const validation = (d: PlanningData) =>
    validateEmployees(d.employees, {
      timezone: d.project.settings.timezone,
      windows: d.project.settings.windows,
      emptySeats: d.emptySeats,
      plan: planIndex(d.project.id),
    });
  const planOf = (id: number, pid?: number): Plan => {
    const p = repo.getPlan(id);
    if (!p || (pid !== undefined && p.projectId !== pid)) throw new HttpError(404, '계획을 찾을 수 없습니다.');
    return p;
  };
  const hasProgress = (pid: number) => [...repo.getProgress(pid).values()].some((p) => p.vacatedAt !== null || p.movedInAt !== null);
  const baseUrl = (req: IncomingMessage) => {
    if (opts.publicUrl) return opts.publicUrl.replace(/\/$/, '');
    const proto = String(req.headers['x-forwarded-proto'] ?? 'http').split(',')[0];
    const host = String(req.headers['x-forwarded-host'] ?? req.headers.host ?? 'localhost');
    return `${proto}://${host}`;
  };
  const publicEmployee = (e: Employee, role: Role | null) => (role === 'admin' ? e : { ...e, token: '' });
  const emit = (pid: number, type: Parameters<Hub['publish']>[1]) => hub.publish(pid, type);

  function liveSnapshot(p: Project, plan: Plan | null) {
    return computeLive({
      now: nowOf(p),
      settings: p.settings,
      plan,
      progress: repo.getProgress(p.id),
      areas: repo.listAreas(p.id),
      resources: repo.listResources(p.id),
    });
  }

  function planDetail(p: Project, plan: Plan) {
    const d = data(p);
    const active = repo.getPlanByStatus(p.id, 'active');
    const compare = plan.status === 'draft' ? (active ?? (plan.basePlanId ? repo.getPlan(plan.basePlanId) : null)) : plan.basePlanId ? repo.getPlan(plan.basePlanId) : null;
    const progress = repo.getProgress(p.id);
    const violations = plan.status === 'archived' ? [] : checkPlan(plan.items, d, progress);
    return {
      plan,
      compareTo: compare ? { id: compare.id, version: compare.version, status: compare.status } : null,
      changes: compare ? diffPlans(compare, plan) : [],
      violations,
      stale: plan.inputRev !== p.dataRev,
      usage: slotUsage(plan, p.settings, d.areas, d.resources),
      slots: buildSlots(p.settings),
    };
  }

  function draftFrom(p: Project, gen: ReturnType<typeof generatePlan>, x: { kind: Plan['kind']; label: string; basePlanId: number | null; delays: DelayInput[]; generatedAt: number }) {
    const plan = repo.insertDraft(p.id, {
      kind: x.kind,
      label: x.label,
      basePlanId: x.basePlanId,
      inputRev: p.dataRev,
      generatedAt: x.generatedAt,
      slotMinutes: p.settings.slotMinutes,
      delays: x.delays,
      items: gen.items,
      metrics: gen.metrics,
      cycles: gen.cycles,
    });
    emit(p.id, 'plan');
    return plan;
  }

  function runGenerate(fn: () => ReturnType<typeof generatePlan>) {
    try {
      return fn();
    } catch (e) {
      if (e instanceof PlanningError)
        throw new HttpError(422, e.message, { issues: e.issues.filter((i) => i.severity === 'error').slice(0, 50) });
      throw e;
    }
  }

  // ---- 인증
  r.add('POST', '/api/login', 'public', async (c) => {
    const b = await c.json<{ role?: string; password?: string }>();
    const role = b.role === 'staff' ? 'staff' : b.role === 'admin' ? 'admin' : null;
    if (!role) throw new HttpError(400, '역할을 선택하세요.');
    const ip = c.req.socket.remoteAddress ?? '';
    const f = loginFailures.get(ip);
    if (f && f.until > Date.now()) throw new HttpError(429, '로그인 시도가 많습니다. 잠시 후 다시 시도하세요.');
    if (!auth.check(role, str(b.password, 200))) {
      const n = (f?.n ?? 0) + 1;
      loginFailures.set(ip, { n, until: n >= 5 ? Date.now() + 60_000 : 0 });
      await new Promise((res) => setTimeout(res, 400));
      throw new HttpError(401, '비밀번호가 맞지 않습니다.');
    }
    loginFailures.delete(ip);
    c.res.setHeader('Set-Cookie', auth.issue(role));
    return { role, label: ROLE_LABEL[role] };
  });
  r.add('POST', '/api/logout', 'public', (c) => {
    c.res.setHeader('Set-Cookie', auth.clearCookie());
    return { ok: true };
  });
  r.add('GET', '/api/me', 'public', (c) => ({ role: c.role, label: c.role ? ROLE_LABEL[c.role] : null }));
  r.add('POST', '/api/password', 'admin', async (c) => {
    const b = await c.json<{ role?: string; password?: string }>();
    const role: Role = b.role === 'staff' ? 'staff' : 'admin';
    const pw = str(b.password, 200);
    if (pw.length < 8) throw new HttpError(400, '비밀번호는 8자 이상이어야 합니다.');
    if (process.env[role === 'admin' ? 'SEATFLOW_ADMIN_PASSWORD' : 'SEATFLOW_STAFF_PASSWORD'])
      throw new HttpError(409, '환경 변수로 정한 비밀번호는 여기서 바꿀 수 없습니다.');
    auth.setPassword(role, pw);
    return { ok: true };
  });

  // ---- 프로젝트
  r.add('GET', '/api/projects', 'staff', () => ({
    projects: repo.listProjects().map((p) => {
      const active = repo.getPlanByStatus(p.id, 'active');
      return { ...p, employeeCount: repo.listEmployees(p.id).length, activePlan: active ? { id: active.id, version: active.version, metrics: active.metrics } : null };
    }),
  }));
  r.add('POST', '/api/projects', 'admin', async (c) => {
    const b = await c.json<{ name?: string; settings?: Record<string, unknown> }>();
    const name = str(b.name, 100).trim();
    if (!name) throw new HttpError(400, '이름을 입력하세요.');
    const settings = cleanSettings(DEFAULT_SETTINGS, b.settings ?? {});
    return { project: repo.createProject(name, settings) };
  });
  r.add('GET', '/api/projects/:pid', 'staff', (c) => {
    const p = project(int(c.params.pid));
    return { project: p, now: nowOf(p) };
  });
  r.add('PATCH', '/api/projects/:pid', 'admin', async (c) => {
    const p = project(int(c.params.pid));
    const b = await c.json<{ name?: string; settings?: Record<string, unknown> }>();
    const settings = b.settings ? cleanSettings(p.settings, b.settings) : p.settings;
    const name = b.name !== undefined ? str(b.name, 100).trim() || p.name : p.name;
    const next = repo.updateProject(p.id, { name, settings }, planningChanged(p.settings, settings));
    emit(p.id, 'data');
    return { project: next, now: nowOf(next) };
  });
  r.add('DELETE', '/api/projects/:pid', 'admin', (c) => {
    repo.deleteProject(project(int(c.params.pid)).id);
    return { ok: true };
  });

  // ---- 배치표
  r.add('GET', '/api/projects/:pid/employees', 'staff', (c) => {
    const p = project(int(c.params.pid));
    const d = data(p);
    const v = validation(d);
    return {
      employees: d.employees.map((e) => publicEmployee(e, c.role)),
      issues: v.issues,
      errorCount: v.errorCount,
      warningCount: v.warningCount,
      kinds: Object.fromEntries(v.prepared.map((x) => [x.emp.id, x.kind])),
      emptySeats: d.emptySeats,
      dataRev: p.dataRev,
    };
  });
  const employeePatch = (b: Record<string, unknown>): Partial<EmployeeInput> => {
    const out: Partial<EmployeeInput> = {};
    for (const k of EMPLOYEE_FIELDS) if (k in b && k !== 'rowNo') (out as Record<string, unknown>)[k] = b[k];
    return out;
  };
  r.add('POST', '/api/projects/:pid/employees', 'admin', async (c) => {
    const p = project(int(c.params.pid));
    const e = repo.createEmployee(p.id, employeePatch(await c.json()));
    emit(p.id, 'data');
    return { employee: e };
  });
  r.add('PATCH', '/api/projects/:pid/employees/:eid', 'admin', async (c) => {
    const p = project(int(c.params.pid));
    const e = repo.updateEmployee(p.id, int(c.params.eid), employeePatch(await c.json()));
    if (!e) throw new HttpError(404, '직원을 찾을 수 없습니다.');
    emit(p.id, 'data');
    return { employee: e };
  });
  r.add('POST', '/api/projects/:pid/employees/delete', 'admin', async (c) => {
    const p = project(int(c.params.pid));
    const b = await c.json<{ ids?: unknown[] }>();
    const ids = (b.ids ?? []).map((x) => Number(x)).filter((x) => Number.isInteger(x) && x > 0);
    const n = repo.deleteEmployees(p.id, ids);
    emit(p.id, 'data');
    return { deleted: n };
  });
  r.add('POST', '/api/projects/:pid/import', 'admin', async (c) => {
    const p = project(int(c.params.pid));
    const mode = c.url.searchParams.get('mode') === 'merge' ? 'merge' : 'replace';
    const buf = await c.raw(25 * 1024 * 1024);
    if (!buf.length) throw new HttpError(400, '파일이 비어 있습니다.');
    let parsed;
    try {
      parsed = await parseWorkbook(buf);
    } catch (e) {
      if (e instanceof ExcelError) throw new HttpError(400, e.message);
      throw e;
    }
    if (!parsed.rows.length) throw new HttpError(400, `'${parsed.sheetName}' 시트에 직원 행이 없습니다.`);
    const result = repo.importEmployees(p.id, parsed.rows, mode);
    if (parsed.emptySeats) repo.replaceEmptySeats(p.id, parsed.emptySeats);
    const v = validation(data(project(p.id)));
    emit(p.id, 'data');
    return {
      ...result,
      mode,
      sheet: parsed.sheetName,
      headerRow: parsed.headerRow,
      ignoredHeaders: parsed.ignoredHeaders,
      missingHeaders: parsed.missingHeaders,
      emptySeats: parsed.emptySeats?.length ?? null,
      errorCount: v.errorCount,
      warningCount: v.warningCount,
    };
  });
  r.add('GET', '/api/projects/:pid/template.xlsx', 'staff', async (c) => {
    const p = project(int(c.params.pid));
    sendFile(c.res, await templateWorkbook(p), 'SeatFlow_배치표_양식.xlsx', XLSX);
  });
  r.add('GET', '/api/projects/:pid/employees.xlsx', 'staff', async (c) => {
    const p = project(int(c.params.pid));
    const d = data(p);
    sendFile(c.res, await employeesWorkbook(d.employees, validation(d).issues), `${p.name}_배치표.xlsx`, XLSX);
  });
  r.add('GET', '/api/projects/:pid/links.xlsx', 'admin', async (c) => {
    const p = project(int(c.params.pid));
    sendFile(c.res, await linksWorkbook(repo.listEmployees(p.id), baseUrl(c.req)), `${p.name}_직원안내링크.xlsx`, XLSX);
  });
  r.add('PUT', '/api/projects/:pid/empty-seats', 'admin', async (c) => {
    const p = project(int(c.params.pid));
    const b = await c.json<{ seats?: Seat[] }>();
    const seats = (Array.isArray(b.seats) ? b.seats : []).slice(0, 20000).map((x) => ({
      building: str(x?.building, 50),
      floor: str(x?.floor, 20),
      zone: str(x?.zone, 50),
      number: str(x?.number, 50),
    }));
    repo.replaceEmptySeats(p.id, seats);
    emit(p.id, 'data');
    return { count: seats.length };
  });

  r.add('POST', '/api/projects/:pid/employees/batch', 'admin', async (c) => {
    const p = project(int(c.params.pid));
    const b = await c.json<{ patches?: { id?: unknown; patch?: Record<string, unknown> }[] }>();
    if (!Array.isArray(b.patches)) throw new HttpError(400, '바꿀 내용이 없습니다.');
    if (b.patches.length > 5000) throw new HttpError(400, '한 번에 5,000명까지 바꿀 수 있습니다.');
    const patches = b.patches.map((x) => ({ id: int(String(x?.id), '직원 번호'), patch: employeePatch(x?.patch ?? {}) }));
    const updated = repo.patchEmployees(p.id, patches);
    emit(p.id, 'data');
    return { updated };
  });

  // ---- 도면(층별 배치도)
  const floorPlanOf = (id: number): FloorPlan => {
    const fp = repo.getFloorPlan(id);
    if (!fp) throw new HttpError(404, '도면을 찾을 수 없습니다.');
    return fp;
  };
  const floorName = (b: { building?: unknown; floor?: unknown }) => {
    const building = norm(str(b.building, 50));
    const floor = norm(str(b.floor, 20));
    if (!building || !floor) throw new HttpError(400, '건물과 층을 입력하세요.');
    return { building, floor };
  };
  const assertFloorFree = (pid: number, building: string, floor: string, exceptId?: number) => {
    const id = floorId(building, floor);
    const dup = repo.listFloorPlans(pid).find((f) => f.id !== exceptId && floorId(f.building, f.floor) === id);
    if (dup) throw new HttpError(409, `${dup.building} ${dup.floor}층 도면이 이미 있습니다.`);
  };
  const docOf = (raw: unknown): FloorPlanDoc => {
    try {
      return cleanDoc(raw);
    } catch (e) {
      if (e instanceof DocError) throw new HttpError(400, e.message);
      throw e;
    }
  };
  r.add('GET', '/api/projects/:pid/floorplans', 'staff', (c) => {
    const p = project(int(c.params.pid));
    return { floorplans: repo.listFloorPlans(p.id) };
  });
  r.add('POST', '/api/projects/:pid/floorplans', 'admin', async (c) => {
    const p = project(int(c.params.pid));
    const b = await c.json<{ building?: string; floor?: string; doc?: unknown; copyFrom?: number }>();
    const { building, floor } = floorName(b);
    assertFloorFree(p.id, building, floor);
    let doc = b.doc === undefined ? undefined : docOf(b.doc);
    let bg: { mime: string; data: Uint8Array } | null = null;
    if (b.copyFrom) {
      const src = floorPlanOf(int(String(b.copyFrom)));
      if (src.projectId !== p.id) throw new HttpError(404, '도면을 찾을 수 없습니다.');
      doc = src.doc;
      bg = repo.getFloorBackground(src.id);
    }
    const fp = repo.createFloorPlan(p.id, building, floor, doc ?? docOf({}), bg);
    emit(p.id, 'layout');
    return { floorplan: fp };
  });
  r.add('POST', '/api/projects/:pid/floorplans/generate', 'admin', (c) => {
    const p = project(int(c.params.pid));
    const d = data(p);
    const have = new Set(repo.listFloorPlans(p.id).map((f) => floorId(f.building, f.floor)));
    const byFloor = new Map<string, Seat[]>();
    const add = (s: Seat) => {
      if (!seatComplete(s)) return;
      const k = floorId(s.building, s.floor);
      if (have.has(k)) return;
      byFloor.set(k, [...(byFloor.get(k) ?? []), s]);
    };
    for (const e of d.employees) {
      add(curSeatRaw(e));
      add(newSeatRaw(e));
    }
    for (const s of d.emptySeats) add({ building: norm(s.building), floor: norm(s.floor), zone: norm(s.zone), number: norm(s.number) });
    if (!byFloor.size) throw new HttpError(400, have.size ? '배치표의 모든 층에 이미 도면이 있습니다.' : '배치표에 좌석이 없습니다. 배치표를 먼저 올리거나 빈 도면을 만드세요.');
    const created = tx(opts.db, () =>
      [...byFloor.values()].map((seats) => repo.createFloorPlan(p.id, seats[0].building, seats[0].floor, generateDoc(seats))),
    );
    emit(p.id, 'layout');
    emit(p.id, 'data');
    return { created: created.length, floorplans: repo.listFloorPlans(p.id) };
  });
  r.add('POST', '/api/projects/:pid/floorplans/import', 'admin', async (c) => {
    const p = project(int(c.params.pid));
    const b = await c.json<{ fromProjectId?: number }>();
    const src = project(int(String(b.fromProjectId), '프로젝트 번호'));
    if (src.id === p.id) throw new HttpError(400, '다른 프로젝트를 고르세요.');
    const have = new Set(repo.listFloorPlans(p.id).map((f) => floorId(f.building, f.floor)));
    let created = 0;
    let skipped = 0;
    tx(opts.db, () => {
      for (const f of repo.listFloorPlans(src.id)) {
        if (have.has(floorId(f.building, f.floor))) {
          skipped++;
          continue;
        }
        repo.createFloorPlan(p.id, f.building, f.floor, f.doc, repo.getFloorBackground(f.id));
        created++;
      }
    });
    emit(p.id, 'layout');
    emit(p.id, 'data');
    return { created, skipped, floorplans: repo.listFloorPlans(p.id) };
  });
  r.add('PUT', '/api/floorplans/:id', 'admin', async (c) => {
    const fp = floorPlanOf(int(c.params.id));
    const p = project(fp.projectId);
    const b = await c.json<{ building?: string; floor?: string; doc?: unknown; baseRev?: number }>();
    if (Number(b.baseRev) !== fp.rev)
      throw new HttpError(409, '그 사이 다른 곳에서 이 도면이 바뀌었습니다. 다시 불러온 뒤 고치세요.', { code: 'STALE_LAYOUT', rev: fp.rev });
    const { building, floor } = floorName({ building: b.building ?? fp.building, floor: b.floor ?? fp.floor });
    assertFloorFree(p.id, building, floor, fp.id);
    const doc = docOf(b.doc);
    // 배경 이미지는 따로 올리므로, 이미지가 없는데 배경 위치만 오면 버린다
    if (!fp.bgMime) doc.background = null;
    const renames = seatRenames(fp, { building, floor, doc });
    const out = tx(opts.db, () => ({ floorplan: repo.saveFloorPlan(fp.id, building, floor, doc), renamed: repo.renameSeats(p.id, renames) }));
    emit(p.id, 'layout');
    emit(p.id, 'data');
    return out;
  });
  r.add('DELETE', '/api/floorplans/:id', 'admin', (c) => {
    const fp = floorPlanOf(int(c.params.id));
    repo.deleteFloorPlan(fp.id);
    emit(fp.projectId, 'layout');
    emit(fp.projectId, 'data');
    return { ok: true };
  });
  r.add('PUT', '/api/floorplans/:id/background', 'admin', async (c) => {
    const fp = floorPlanOf(int(c.params.id));
    const buf = await c.raw(20 * 1024 * 1024);
    const mime = sniffImage(buf);
    if (!mime) throw new HttpError(400, 'PNG, JPG, WebP, SVG 이미지만 올릴 수 있습니다. PDF·CAD 도면은 이미지로 내보내 올리세요.');
    const nw = Number(c.url.searchParams.get('w'));
    const nh = Number(c.url.searchParams.get('h'));
    const ratio = nw > 0 && nh > 0 ? nh / nw : null;
    const doc = { ...fp.doc };
    const cur = doc.background;
    const w = cur?.w ?? doc.width;
    const h = ratio ? Math.round(w * ratio) : (cur?.h ?? doc.height);
    doc.background = { x: cur?.x ?? 0, y: cur?.y ?? 0, w, h, opacity: cur?.opacity ?? 0.5 };
    doc.height = Math.max(doc.height, doc.background.y + h);
    const out = repo.setFloorBackground(fp.id, { mime, data: buf }, doc);
    emit(fp.projectId, 'layout');
    return { floorplan: out };
  });
  r.add('DELETE', '/api/floorplans/:id/background', 'admin', (c) => {
    const fp = floorPlanOf(int(c.params.id));
    const out = repo.setFloorBackground(fp.id, null, { ...fp.doc, background: null });
    emit(fp.projectId, 'layout');
    return { floorplan: out };
  });
  const sendBackground = (c: Ctx, id: number) => {
    const bg = repo.getFloorBackground(id);
    if (!bg) throw new HttpError(404, '배경 도면이 없습니다.');
    const headers: Record<string, string | number> = {
      ...SECURITY_HEADERS,
      'Content-Type': bg.mime,
      'Content-Length': bg.data.length,
      'Cache-Control': 'private, max-age=86400',
    };
    // SVG 안의 스크립트가 이 사이트 권한으로 돌지 않게
    if (bg.mime === 'image/svg+xml') headers['Content-Security-Policy'] = "default-src 'none'; style-src 'unsafe-inline'; img-src data:; sandbox";
    c.res.writeHead(200, headers);
    c.res.end(bg.data);
    return undefined;
  };
  r.add('GET', '/api/floorplans/:id/background', 'staff', (c) => sendBackground(c, int(c.params.id)));

  // ---- 조건: 임시 적치 공간, 공유 자원
  r.add('GET', '/api/projects/:pid/conditions', 'staff', (c) => {
    const p = project(int(c.params.pid));
    return { areas: repo.listAreas(p.id), resources: repo.listResources(p.id) };
  });
  r.add('POST', '/api/projects/:pid/areas', 'admin', async (c) => {
    const p = project(int(c.params.pid));
    const b = await c.json<Partial<StagingArea>>();
    const a = repo.saveArea(p.id, { ...b, id: undefined });
    emit(p.id, 'data');
    return { area: a };
  });
  r.add('PATCH', '/api/projects/:pid/areas/:id', 'admin', async (c) => {
    const p = project(int(c.params.pid));
    const id = int(c.params.id);
    const cur = repo.listAreas(p.id).find((a) => a.id === id);
    if (!cur) throw new HttpError(404, '임시 적치 공간을 찾을 수 없습니다.');
    const a = repo.saveArea(p.id, { ...cur, ...(await c.json<Partial<StagingArea>>()), id });
    emit(p.id, 'data');
    return { area: a };
  });
  r.add('DELETE', '/api/projects/:pid/areas/:id', 'admin', (c) => {
    const p = project(int(c.params.pid));
    repo.deleteArea(p.id, int(c.params.id));
    emit(p.id, 'data');
    return { ok: true };
  });
  const cleanResource = (b: Partial<SharedResource>): Partial<SharedResource> => {
    const out: Partial<SharedResource> = { ...b };
    if (b.windows !== undefined) {
      if (!Array.isArray(b.windows)) throw new HttpError(400, '시간대별 한도 형식이 잘못되었습니다.');
      out.windows = b.windows.map((w: CapacityWindow) => {
        const [win] = cleanWindows([w]);
        const cap = Math.floor(Number(w.capacity));
        if (!(cap >= 0)) throw new HttpError(400, '한도는 0 이상이어야 합니다.');
        return { ...win, capacity: cap };
      });
    }
    return out;
  };
  r.add('POST', '/api/projects/:pid/resources', 'admin', async (c) => {
    const p = project(int(c.params.pid));
    const x = repo.saveResource(p.id, { ...cleanResource(await c.json()), id: undefined });
    emit(p.id, 'data');
    return { resource: x };
  });
  r.add('PATCH', '/api/projects/:pid/resources/:id', 'admin', async (c) => {
    const p = project(int(c.params.pid));
    const id = int(c.params.id);
    const cur = repo.listResources(p.id).find((x) => x.id === id);
    if (!cur) throw new HttpError(404, '공유 자원을 찾을 수 없습니다.');
    const x = repo.saveResource(p.id, { ...cur, ...cleanResource(await c.json()), id });
    emit(p.id, 'data');
    return { resource: x };
  });
  r.add('DELETE', '/api/projects/:pid/resources/:id', 'admin', (c) => {
    const p = project(int(c.params.pid));
    repo.deleteResource(p.id, int(c.params.id));
    emit(p.id, 'data');
    return { ok: true };
  });

  // ---- 계획
  r.add('GET', '/api/projects/:pid/plans', 'staff', (c) => {
    const p = project(int(c.params.pid));
    return { plans: repo.listPlans(p.id), dataRev: p.dataRev };
  });
  r.add('POST', '/api/projects/:pid/plans', 'admin', async (c) => {
    const p = project(int(c.params.pid));
    const b = await c.json<{ basePlanId?: number | null; keepPins?: boolean }>();
    const d = data(p);
    const base = b.basePlanId ? planOf(Number(b.basePlanId), p.id) : null;
    const pins = b.keepPins !== false && base ? base.items.filter((i) => i.pinned) : [];
    const active = repo.getPlanByStatus(p.id, 'active');
    const now = nowOf(p);
    let gen;
    let kind: Plan['kind'] = 'initial';
    let label = base ? `재계산 (고정 ${pins.length}명 유지)` : '처음 계획';
    let delays: DelayInput[] = [];
    if (active && hasProgress(p.id)) {
      // 이사가 이미 시작됨: 진행 기록을 반영해 현재 시각 이후만 다시 계산
      kind = 'delay';
      delays = base?.kind === 'delay' ? base.delays : [];
      label = base?.kind === 'delay' ? base.label : `현재 시각 이후 전체 재계산 (고정 ${pins.length}명 유지)`;
      const live = { now, basePlan: active, progress: repo.getProgress(p.id), delays, freeAll: base?.kind !== 'delay' };
      gen = runGenerate(() => generatePlan(d, { pins, live }));
    } else {
      gen = runGenerate(() => generatePlan(d, { pins }));
    }
    const plan = draftFrom(p, gen, { kind, label, basePlanId: base?.id ?? active?.id ?? null, delays, generatedAt: now });
    return planDetail(p, plan);
  });
  r.add('POST', '/api/projects/:pid/replan-delay', 'admin', async (c) => {
    const p = project(int(c.params.pid));
    const active = repo.getPlanByStatus(p.id, 'active');
    if (!active) throw new HttpError(409, '확정된 계획이 없습니다.');
    const b = await c.json<{ delays?: { employeeId?: number; minutes?: number }[] }>();
    const delays: DelayInput[] = (b.delays ?? [])
      .map((x) => ({ employeeId: Number(x.employeeId), minutes: Math.max(0, Math.min(600, Math.floor(Number(x.minutes) || 0))) }))
      .filter((x) => active.items.some((i) => i.employeeId === x.employeeId));
    if (!delays.length) throw new HttpError(400, '지연 직원을 선택하세요.');
    const now = nowOf(p);
    const gen = runGenerate(() => generatePlan(data(p), { live: { now, basePlan: active, progress: repo.getProgress(p.id), delays } }));
    const names = new Map(repo.listEmployees(p.id).map((e) => [e.id, e.name]));
    const first = delays[0];
    const label = `지연 재조정: ${names.get(first.employeeId) ?? first.employeeId} +${first.minutes}분${delays.length > 1 ? ` 외 ${delays.length - 1}명` : ''}`;
    const plan = draftFrom(p, gen, { kind: 'delay', label, basePlanId: active.id, delays, generatedAt: now });
    return { ...planDetail(p, plan), affectedIds: gen.affectedIds };
  });
  r.add('GET', '/api/plans/:id', 'staff', (c) => {
    const plan = planOf(int(c.params.id));
    return planDetail(project(plan.projectId), plan);
  });
  r.add('PATCH', '/api/plans/:id/items/:eid', 'admin', async (c) => {
    const plan = planOf(int(c.params.id));
    if (plan.status !== 'draft') throw new HttpError(409, '초안만 고칠 수 있습니다.');
    const p = project(plan.projectId);
    const eid = int(c.params.eid);
    const it = plan.items.find((i) => i.employeeId === eid);
    if (!it) throw new HttpError(404, '계획에 없는 직원입니다.');
    const b = await c.json<{ pinned?: boolean; mode?: string; vacateStart?: number | null; moveInStart?: number | null; stagingAreaId?: number | null }>();
    if ('mode' in b) {
      const slots = buildSlots(p.settings);
      const slot = (t: unknown) => {
        const s = slots.find((x) => x.start === Number(t));
        if (!s) throw new HttpError(400, '시간대를 선택하세요.');
        return s;
      };
      if (b.mode === 'direct') {
        const s = slot(it.kind === 'new' ? b.moveInStart : b.vacateStart ?? b.moveInStart);
        it.mode = 'direct';
        it.vacateStart = it.kind === 'new' ? null : s.start;
        it.vacateEnd = it.kind === 'new' ? null : s.end;
        it.moveInStart = it.kind === 'leave' ? null : s.start;
        it.moveInEnd = it.kind === 'leave' ? null : s.end;
        it.stagingAreaId = null;
      } else if (b.mode === 'staged') {
        if (it.kind !== 'move') throw new HttpError(400, '이동 직원만 임시 적치를 거칠 수 있습니다.');
        const v = slot(b.vacateStart);
        const m = slot(b.moveInStart);
        if (v.start >= m.start) throw new HttpError(400, '적치 반입이 새 자리 반입보다 앞서야 합니다.');
        const area = repo.listAreas(p.id).find((a) => a.id === Number(b.stagingAreaId));
        if (!area) throw new HttpError(400, '임시 적치 공간을 선택하세요.');
        Object.assign(it, { mode: 'staged', vacateStart: v.start, vacateEnd: v.end, moveInStart: m.start, moveInEnd: m.end, stagingAreaId: area.id });
      } else throw new HttpError(400, '방식은 direct 또는 staged입니다.');
      it.reason = null;
      it.reasonCode = null;
      it.rootId = null;
      it.pinned = true;
    }
    if (typeof b.pinned === 'boolean') {
      if (b.pinned && it.mode === 'blocked') throw new HttpError(400, '배정 불가 항목은 시간을 정한 뒤 고정할 수 있습니다.');
      it.pinned = b.pinned;
    }
    assignSeq(plan.items);
    plan.metrics = planMetrics(plan.items, plan.slotMinutes, plan.cycles.length);
    repo.savePlanData(plan);
    emit(p.id, 'plan');
    return planDetail(p, plan);
  });
  r.add('POST', '/api/plans/:id/confirm', 'admin', async (c) => {
    const plan = planOf(int(c.params.id));
    if (plan.status !== 'draft') throw new HttpError(409, '초안만 확정할 수 있습니다.');
    const p = project(plan.projectId);
    const b = await c.json<{ force?: boolean }>();
    if (plan.inputRev !== p.dataRev)
      throw new HttpError(409, '계획을 만든 뒤 배치표나 조건이 바뀌었습니다. 다시 계산한 뒤 확정하세요.', { code: 'STALE' });
    const active = repo.getPlanByStatus(p.id, 'active');
    if (plan.kind === 'delay' && (!active || active.id !== plan.basePlanId))
      throw new HttpError(409, '그 사이 확정 계획이 바뀌었습니다. 지연 재조정을 다시 하세요.', { code: 'BASE_CHANGED' });
    const violations = checkPlan(plan.items, data(p), repo.getProgress(p.id));
    if (violations.length) throw new HttpError(409, `제약을 어기는 일정이 ${violations.length}건 있습니다.`, { code: 'VIOLATIONS', violations: violations.slice(0, 50) });
    if (plan.metrics.blocked > 0 && !b.force)
      throw new HttpError(409, `배정하지 못한 직원이 ${plan.metrics.blocked}명 있습니다.`, { code: 'HAS_BLOCKED' });
    const confirmed = repo.confirmPlan(plan);
    emit(p.id, 'plan');
    return planDetail(p, confirmed);
  });
  r.add('POST', '/api/plans/:id/discard', 'admin', (c) => {
    const plan = planOf(int(c.params.id));
    if (plan.status !== 'draft') throw new HttpError(409, '초안만 버릴 수 있습니다.');
    repo.archivePlan(plan.id);
    emit(plan.projectId, 'plan');
    return { ok: true };
  });
  r.add('GET', '/api/plans/:id/export.xlsx', 'staff', async (c) => {
    const plan = planOf(int(c.params.id));
    const p = project(plan.projectId);
    const d = data(p);
    const buf = await planWorkbook({
      project: p,
      plan,
      employees: d.employees,
      prepared: validation(d).prepared,
      areas: d.areas,
      resources: d.resources,
      live: plan.status === 'active' ? liveSnapshot(p, plan) : null,
    });
    const day = plan.metrics.startAt ? fmtDate(plan.metrics.startAt, p.settings.timezone) : '';
    sendFile(c.res, buf, `${p.name}_이동표_v${plan.version}${day ? `_${day}` : ''}.xlsx`, XLSX);
  });

  // ---- 당일 진행
  r.add('GET', '/api/projects/:pid/live', 'staff', (c) => {
    const p = project(int(c.params.pid));
    const active = repo.getPlanByStatus(p.id, 'active');
    const draft = repo.getPlanByStatus(p.id, 'draft');
    const employees = repo.listEmployees(p.id).map((e) => ({ id: e.id, empNo: e.empNo, name: e.name, dept: e.dept }));
    return {
      snapshot: liveSnapshot(p, active),
      plan: active ? { id: active.id, version: active.version, confirmedAt: active.confirmedAt, label: active.label, items: active.items, slotMinutes: active.slotMinutes, stale: active.inputRev !== p.dataRev } : null,
      draft: draft ? { id: draft.id, version: draft.version, kind: draft.kind, label: draft.label } : null,
      employees,
      areas: repo.listAreas(p.id),
      settings: p.settings,
    };
  });
  const setProgress = (p: Project, eid: number, field: string, value: boolean, actor: string, at: number | null, note: string) => {
    const active = repo.getPlanByStatus(p.id, 'active');
    const it = active?.items.find((i) => i.employeeId === eid);
    if (!it) throw new HttpError(409, '확정된 계획에 없는 직원입니다.');
    if (field !== 'vacated' && field !== 'movedIn') throw new HttpError(400, 'field는 vacated 또는 movedIn입니다.');
    if (field === 'vacated' && it.kind === 'new') throw new HttpError(400, '신규 입주 직원은 비울 자리가 없습니다.');
    if (field === 'movedIn' && it.kind === 'leave') throw new HttpError(400, '비우기만 하는 직원은 새 자리가 없습니다.');
    const now = nowOf(p);
    const when = value ? (at ?? now) : null;
    const prog = repo.getProgress(p.id).get(eid);
    const st = progressState(it, prog);
    if (field === 'movedIn' && value && it.kind === 'move' && !prog?.vacatedAt) repo.setProgress(p.id, eid, 'vacated', when, actor, '새 자리 이동 완료와 함께 기록', now);
    if (field === 'vacated' && !value && st.movedIn) repo.setProgress(p.id, eid, 'movedIn', null, actor, '기존 자리 비움 취소와 함께 취소', now);
    repo.setProgress(p.id, eid, field, when, actor, note, now);
    emit(p.id, 'progress');
  };
  r.add('POST', '/api/projects/:pid/progress/:eid', 'staff', async (c) => {
    const p = project(int(c.params.pid));
    const b = await c.json<{ field?: string; value?: boolean; at?: string | number | null; note?: string; by?: string }>();
    let at: number | null = null;
    if (b.at !== undefined && b.at !== null && b.at !== '') {
      at = typeof b.at === 'number' ? b.at : isLocalDateTime(String(b.at)) ? localToEpoch(String(b.at), p.settings.timezone) : NaN;
      if (!Number.isFinite(at)) throw new HttpError(400, '시각 형식이 잘못되었습니다.');
    }
    const who = str(b.by, 40).trim();
    const actor = `${ROLE_LABEL[c.role!]}${who ? `:${who}` : ''}`;
    setProgress(p, int(c.params.eid), str(b.field), b.value !== false, actor, at, str(b.note, 300));
    return { ok: true, snapshot: liveSnapshot(p, repo.getPlanByStatus(p.id, 'active')) };
  });
  r.add('GET', '/api/projects/:pid/progress/:eid/log', 'staff', (c) => {
    project(int(c.params.pid));
    return { log: repo.progressLog(int(c.params.eid)) };
  });
  r.add('POST', '/api/projects/:pid/clock', 'admin', async (c) => {
    const p = project(int(c.params.pid));
    if (!p.settings.rehearsal) throw new HttpError(409, '리허설 모드에서만 시각을 바꿀 수 있습니다.');
    const b = await c.json<{ set?: string | null; advanceMinutes?: number }>();
    let offset = p.settings.clockOffsetMs;
    if (b.set === null) offset = 0;
    else if (typeof b.set === 'string') {
      if (!isLocalDateTime(b.set)) throw new HttpError(400, '시각 형식이 잘못되었습니다.');
      offset = localToEpoch(b.set, p.settings.timezone) - Date.now();
    }
    if (typeof b.advanceMinutes === 'number' && Number.isFinite(b.advanceMinutes)) offset += Math.round(b.advanceMinutes) * 60_000;
    const next = repo.updateProject(p.id, { settings: { ...p.settings, clockOffsetMs: offset } }, false);
    emit(p.id, 'clock');
    return { now: nowOf(next), local: epochToLocal(nowOf(next), p.settings.timezone) };
  });
  r.add('POST', '/api/projects/:pid/reset-progress', 'admin', (c) => {
    const p = project(int(c.params.pid));
    if (!p.settings.rehearsal) throw new HttpError(409, '리허설 모드에서만 진행 기록을 지울 수 있습니다.');
    repo.resetProgress(p.id);
    emit(p.id, 'progress');
    return { ok: true };
  });
  r.add('GET', '/api/projects/:pid/events', 'staff', (c) => {
    const p = project(int(c.params.pid));
    hub.subscribe(p.id, c.req, c.res);
    return undefined;
  });

  // ---- 직원 개인 화면
  const byToken = (token: string) => {
    const x = repo.getEmployeeByToken(token);
    if (!x || token.length < 16) throw new HttpError(404, '안내 링크가 올바르지 않습니다. 운영자에게 문의하세요.');
    return { ...x, project: project(x.projectId) };
  };
  /** 직원의 지금 자리·새 자리가 있는 층 도면 */
  const employeeFloors = (pid: number, seats: (Seat | null | undefined)[]) => {
    const ids = new Set(seats.filter((x): x is Seat => !!x).map((x) => floorId(x.building, x.floor)));
    return repo.listFloorPlans(pid).filter((f) => ids.has(floorId(f.building, f.floor)));
  };
  r.add('GET', '/api/e/:token', 'public', (c) => {
    const { employee: e, project: p } = byToken(c.params.token);
    const active = repo.getPlanByStatus(p.id, 'active');
    const item: PlanItem | null = active?.items.find((i) => i.employeeId === e.id) ?? null;
    const snap = active && item ? liveSnapshot(p, active) : null;
    const live = snap?.employees.find((l) => l.employeeId === e.id) ?? null;
    const area = item?.stagingAreaId ? repo.listAreas(p.id).find((a) => a.id === item.stagingAreaId) ?? null : null;
    const v = validation(data(p));
    const prep = v.prepared.find((x) => x.emp.id === e.id);
    const prog = repo.getProgress(p.id).get(e.id);
    const curSeat = item?.from ?? prep?.cur ?? null;
    const newSeat = item?.to ?? prep?.next ?? null;
    return {
      project: { name: p.name, timezone: p.settings.timezone, rehearsal: p.settings.rehearsal, slotMinutes: p.settings.slotMinutes },
      now: nowOf(p),
      employee: { name: e.name, empNo: e.empNo, dept: e.dept },
      kind: prep?.kind ?? null,
      curSeat,
      newSeat,
      floors: employeeFloors(p.id, [curSeat, newSeat]).map((f) => ({ id: f.id, building: f.building, floor: f.floor, doc: f.doc, bgRev: f.bgRev, hasBg: !!f.bgMime })),
      plan: active ? { version: active.version, confirmedAt: active.confirmedAt } : null,
      item,
      live,
      stagingArea: area,
      progress: { vacatedAt: prog?.vacatedAt ?? null, movedInAt: prog?.movedInAt ?? null },
      seatText: { cur: seatLabel(item?.from ?? prep?.cur), next: seatLabel(item?.to ?? prep?.next) },
    };
  });
  r.add('GET', '/api/e/:token/floorplans/:id/background', 'public', (c) => {
    const { employee: e, project: p } = byToken(c.params.token);
    const id = int(c.params.id);
    const v = validation(data(p)).prepared.find((x) => x.emp.id === e.id);
    const it = repo.getPlanByStatus(p.id, 'active')?.items.find((i) => i.employeeId === e.id);
    // 자기 자리가 있는 층의 도면만
    if (!employeeFloors(p.id, [it?.from ?? v?.cur, it?.to ?? v?.next]).some((f) => f.id === id)) throw new HttpError(404, '도면을 찾을 수 없습니다.');
    return sendBackground(c, id);
  });
  r.add('POST', '/api/e/:token/progress', 'public', async (c) => {
    const { employee: e, project: p } = byToken(c.params.token);
    const b = await c.json<{ field?: string; value?: boolean }>();
    setProgress(p, e.id, str(b.field), b.value !== false, '본인', null, '');
    return { ok: true };
  });
  r.add('GET', '/api/e/:token/events', 'public', (c) => {
    const { project: p } = byToken(c.params.token);
    hub.subscribe(p.id, c.req, c.res);
    return undefined;
  });
  r.add('GET', '/api/health', 'public', () => ({ ok: true }));

  // ---- 요청 처리
  async function handle(req: IncomingMessage, res: ServerResponse) {
    const url = new URL(req.url ?? '/', 'http://localhost');
    const method = req.method ?? 'GET';
    try {
      if (!url.pathname.startsWith('/api/')) {
        if ((method === 'GET' || method === 'HEAD') && opts.staticDir && serveStatic(opts.staticDir, req, res, url.pathname)) return;
        throw new HttpError(404, '찾을 수 없습니다.');
      }
      const m = r.match(method, url.pathname);
      if (!m) throw new HttpError(404, '찾을 수 없는 API입니다.');
      if ('notAllowed' in m) throw new HttpError(405, '허용하지 않는 메서드입니다.');
      const role = auth.roleOf(req);
      const need = m.route.need;
      if (need !== 'public') {
        if (!role) throw new HttpError(401, '로그인이 필요합니다.');
        if (ROLE_RANK[role] < ROLE_RANK[need]) throw new HttpError(403, '운영자만 할 수 있습니다.');
      }
      // 다른 사이트에서 보낸 요청 차단: 상태를 바꾸는 요청에는 사용자 정의 머리글이 있어야 한다
      if (method !== 'GET' && method !== 'HEAD' && req.headers['x-seatflow'] !== '1') throw new HttpError(403, '잘못된 요청입니다.');
      let rawCache: Buffer | null = null;
      const ctx: Ctx = {
        req,
        res,
        url,
        params: m.params,
        role,
        async raw(limit = 2 * 1024 * 1024) {
          rawCache ??= await readBody(req, limit);
          return rawCache;
        },
        async json<T>() {
          const buf = await ctx.raw();
          if (!buf.length) return {} as T;
          try {
            const v = JSON.parse(buf.toString('utf8'));
            if (!v || typeof v !== 'object') throw new Error();
            return v as T;
          } catch {
            throw new HttpError(400, 'JSON 형식이 잘못되었습니다.');
          }
        },
      };
      const out = await m.route.handler(ctx);
      if (out !== undefined && !res.headersSent) sendJson(res, 200, out);
    } catch (e) {
      if (res.headersSent) {
        res.end();
        return;
      }
      if (e instanceof HttpError) sendJson(res, e.status, { error: e.message, ...e.extra });
      else {
        opts.log?.(`오류: ${(e as Error).stack ?? e}`);
        sendJson(res, 500, { error: '서버 오류가 발생했습니다.' });
      }
    }
  }

  return { handle: (req, res) => void handle(req, res), repo, auth, hub };
}
