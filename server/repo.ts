import { randomBytes } from 'node:crypto';
import type {
  CapacityWindow,
  Employee,
  EmployeeInput,
  Plan,
  PlanKind,
  PlanStatus,
  PlanSummary,
  Progress,
  Project,
  ProjectSettings,
  ResourceScope,
  Seat,
  SharedResource,
  StagingArea,
  StagingPref,
} from '../shared/types.ts';
import { emptyDoc, type FloorPlan, type FloorPlanDoc } from '../shared/floorplan.ts';
import { curSeatRaw, newSeatRaw, seatComplete, seatKey } from '../shared/seats.ts';
import { tx, type Db } from './db.ts';

type Row = Record<string, unknown>;
const s = (v: unknown) => (v == null ? '' : String(v));
const n = (v: unknown) => Number(v ?? 0);

export const DEFAULT_SETTINGS: ProjectSettings = {
  timezone: 'Asia/Seoul',
  slotMinutes: 15,
  graceMinutes: 5,
  windows: [],
  rehearsal: false,
  clockOffsetMs: 0,
};

export function newToken(): string {
  return randomBytes(18).toString('base64url');
}

const EMP_COLS: [keyof EmployeeInput, string][] = [
  ['empNo', 'emp_no'],
  ['name', 'name'],
  ['dept', 'dept'],
  ['kindInput', 'kind_input'],
  ['curBuilding', 'cur_building'],
  ['curFloor', 'cur_floor'],
  ['curZone', 'cur_zone'],
  ['curNumber', 'cur_number'],
  ['newBuilding', 'new_building'],
  ['newFloor', 'new_floor'],
  ['newZone', 'new_zone'],
  ['newNumber', 'new_number'],
  ['unavailableText', 'unavailable_text'],
  ['mandatoryText', 'mandatory_text'],
  ['stagingPref', 'staging_pref'],
  ['note', 'note'],
  ['rowNo', 'row_no'],
];
export const EMPLOYEE_FIELDS = EMP_COLS.map(([k]) => k);

function toEmployee(r: Row): Employee {
  return {
    id: n(r.id),
    empNo: s(r.emp_no),
    name: s(r.name),
    dept: s(r.dept),
    kindInput: s(r.kind_input),
    curBuilding: s(r.cur_building),
    curFloor: s(r.cur_floor),
    curZone: s(r.cur_zone),
    curNumber: s(r.cur_number),
    newBuilding: s(r.new_building),
    newFloor: s(r.new_floor),
    newZone: s(r.new_zone),
    newNumber: s(r.new_number),
    unavailableText: s(r.unavailable_text),
    mandatoryText: s(r.mandatory_text),
    stagingPref: (s(r.staging_pref) || 'auto') as StagingPref,
    note: s(r.note),
    rowNo: r.row_no == null ? null : n(r.row_no),
    token: s(r.token),
  };
}

function cleanEmployee(e: Partial<EmployeeInput>): Partial<EmployeeInput> {
  const out: Partial<EmployeeInput> = {};
  for (const [k] of EMP_COLS) {
    if (!(k in e)) continue;
    const v = e[k];
    if (k === 'rowNo') out.rowNo = v == null || v === '' ? null : Number(v);
    else if (k === 'stagingPref') out.stagingPref = (['auto', 'force', 'forbid'].includes(String(v)) ? v : 'auto') as StagingPref;
    else (out as Record<string, unknown>)[k] = String(v ?? '').slice(0, 500);
  }
  return out;
}

export class Repo {
  db: Db;
  constructor(db: Db) {
    this.db = db;
  }

  // ---- meta
  getMeta(key: string): string | null {
    const r = this.db.prepare('SELECT value FROM meta WHERE key = ?').get(key) as Row | undefined;
    return r ? s(r.value) : null;
  }
  setMeta(key: string, value: string): void {
    this.db.prepare('INSERT INTO meta(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, value);
  }

  // ---- projects
  private toProject(r: Row): Project {
    return {
      id: n(r.id),
      name: s(r.name),
      createdAt: n(r.created_at),
      updatedAt: n(r.updated_at),
      dataRev: n(r.data_rev),
      settings: { ...DEFAULT_SETTINGS, ...(JSON.parse(s(r.settings)) as Partial<ProjectSettings>) },
    };
  }
  listProjects(): Project[] {
    return (this.db.prepare('SELECT * FROM projects ORDER BY id DESC').all() as Row[]).map((r) => this.toProject(r));
  }
  getProject(id: number): Project | null {
    const r = this.db.prepare('SELECT * FROM projects WHERE id = ?').get(id) as Row | undefined;
    return r ? this.toProject(r) : null;
  }
  createProject(name: string, settings: Partial<ProjectSettings>): Project {
    const now = Date.now();
    const r = this.db
      .prepare('INSERT INTO projects(name, settings, created_at, updated_at) VALUES (?, ?, ?, ?)')
      .run(name, JSON.stringify({ ...DEFAULT_SETTINGS, ...settings }), now, now);
    return this.getProject(Number(r.lastInsertRowid))!;
  }
  updateProject(id: number, patch: { name?: string; settings?: ProjectSettings }, bump: boolean): Project {
    const p = this.getProject(id)!;
    const name = patch.name ?? p.name;
    const settings = patch.settings ?? p.settings;
    this.db
      .prepare(`UPDATE projects SET name = ?, settings = ?, updated_at = ?${bump ? ', data_rev = data_rev + 1' : ''} WHERE id = ?`)
      .run(name, JSON.stringify(settings), Date.now(), id);
    return this.getProject(id)!;
  }
  bumpRev(id: number): void {
    this.db.prepare('UPDATE projects SET data_rev = data_rev + 1, updated_at = ? WHERE id = ?').run(Date.now(), id);
  }
  deleteProject(id: number): void {
    this.db.prepare('DELETE FROM projects WHERE id = ?').run(id);
  }

  // ---- employees
  listEmployees(pid: number): Employee[] {
    return (this.db.prepare('SELECT * FROM employees WHERE project_id = ? ORDER BY COALESCE(row_no, 1e9), id').all(pid) as Row[]).map(toEmployee);
  }
  getEmployee(pid: number, id: number): Employee | null {
    const r = this.db.prepare('SELECT * FROM employees WHERE id = ? AND project_id = ?').get(id, pid) as Row | undefined;
    return r ? toEmployee(r) : null;
  }
  getEmployeeByToken(token: string): { projectId: number; employee: Employee } | null {
    const r = this.db.prepare('SELECT * FROM employees WHERE token = ?').get(token) as Row | undefined;
    return r ? { projectId: n(r.project_id), employee: toEmployee(r) } : null;
  }
  private insertEmployeeRow(pid: number, e: Partial<EmployeeInput>, now: number): number {
    const c = cleanEmployee(e);
    const cols = EMP_COLS.filter(([k]) => k in c);
    const sql = `INSERT INTO employees(project_id, token, created_at, updated_at${cols.map(([, col]) => `, ${col}`).join('')}) VALUES (?, ?, ?, ?${cols.map(() => ', ?').join('')})`;
    const vals = cols.map(([k]) => (c as Record<string, string | number | null>)[k]);
    const r = this.db.prepare(sql).run(pid, newToken(), now, now, ...vals);
    return Number(r.lastInsertRowid);
  }
  createEmployee(pid: number, e: Partial<EmployeeInput>): Employee {
    const id = tx(this.db, () => {
      const id = this.insertEmployeeRow(pid, e, Date.now());
      this.bumpRev(pid);
      return id;
    });
    return this.getEmployee(pid, id)!;
  }
  updateEmployee(pid: number, id: number, patch: Partial<EmployeeInput>): Employee | null {
    const c = cleanEmployee(patch);
    const cols = EMP_COLS.filter(([k]) => k in c);
    if (!cols.length) return this.getEmployee(pid, id);
    tx(this.db, () => {
      this.db
        .prepare(`UPDATE employees SET ${cols.map(([, col]) => `${col} = ?`).join(', ')}, updated_at = ? WHERE id = ? AND project_id = ?`)
        .run(...cols.map(([k]) => (c as Record<string, string | number | null>)[k]), Date.now(), id, pid);
      this.bumpRev(pid);
    });
    return this.getEmployee(pid, id);
  }
  deleteEmployees(pid: number, ids: number[]): number {
    return tx(this.db, () => {
      let count = 0;
      const st = this.db.prepare('DELETE FROM employees WHERE id = ? AND project_id = ?');
      for (const id of ids) count += Number(st.run(id, pid).changes);
      this.bumpRev(pid);
      return count;
    });
  }
  /** replace: 전체 교체(사번이 같으면 개인 링크 유지), merge: 사번 기준으로 갱신·추가 */
  importEmployees(pid: number, rows: Partial<EmployeeInput>[], mode: 'replace' | 'merge'): { inserted: number; updated: number; removed: number } {
    return tx(this.db, () => {
      const now = Date.now();
      const existing = this.listEmployees(pid);
      const byNo = new Map<string, Employee[]>();
      for (const e of existing) {
        const k = e.empNo.trim().toUpperCase();
        if (!k) continue;
        byNo.set(k, [...(byNo.get(k) ?? []), e]);
      }
      let inserted = 0;
      let updated = 0;
      let removed = 0;
      const keep = new Set<number>();
      const usedIds = new Set<number>();
      for (const row of rows) {
        const k = String(row.empNo ?? '').trim().toUpperCase();
        const match = k ? (byNo.get(k) ?? []).find((e) => !usedIds.has(e.id)) : undefined;
        if (match) {
          usedIds.add(match.id);
          keep.add(match.id);
          const c = cleanEmployee({ ...emptyInput(), ...row });
          const cols = EMP_COLS.filter(([key]) => key in c);
          this.db
            .prepare(`UPDATE employees SET ${cols.map(([, col]) => `${col} = ?`).join(', ')}, updated_at = ? WHERE id = ?`)
            .run(...cols.map(([key]) => (c as Record<string, string | number | null>)[key]), now, match.id);
          updated++;
        } else {
          keep.add(this.insertEmployeeRow(pid, { ...emptyInput(), ...row }, now));
          inserted++;
        }
      }
      if (mode === 'replace') {
        const del = this.db.prepare('DELETE FROM employees WHERE id = ?');
        for (const e of existing) if (!keep.has(e.id)) removed += Number(del.run(e.id).changes);
      }
      this.bumpRev(pid);
      return { inserted, updated, removed };
    });
  }

  // ---- staging areas
  listAreas(pid: number): StagingArea[] {
    return (this.db.prepare('SELECT * FROM staging_areas WHERE project_id = ? ORDER BY id').all(pid) as Row[]).map((r) => ({
      id: n(r.id),
      name: s(r.name),
      building: s(r.building),
      floor: s(r.floor),
      zone: s(r.zone),
      capacity: n(r.capacity),
      note: s(r.note),
    }));
  }
  saveArea(pid: number, a: Partial<StagingArea> & { id?: number }): StagingArea {
    const vals = [s(a.name).slice(0, 100) || '임시 적치 공간', s(a.building), s(a.floor), s(a.zone), Math.max(0, Math.floor(n(a.capacity))), s(a.note)];
    const id = tx(this.db, () => {
      let id = a.id;
      if (id) this.db.prepare('UPDATE staging_areas SET name=?, building=?, floor=?, zone=?, capacity=?, note=? WHERE id=? AND project_id=?').run(...vals, id, pid);
      else id = Number(this.db.prepare('INSERT INTO staging_areas(name, building, floor, zone, capacity, note, project_id) VALUES (?,?,?,?,?,?,?)').run(...vals, pid).lastInsertRowid);
      this.bumpRev(pid);
      return id;
    });
    return this.listAreas(pid).find((x) => x.id === id)!;
  }
  deleteArea(pid: number, id: number): void {
    tx(this.db, () => {
      this.db.prepare('DELETE FROM staging_areas WHERE id = ? AND project_id = ?').run(id, pid);
      this.bumpRev(pid);
    });
  }

  // ---- resources
  listResources(pid: number): SharedResource[] {
    return (this.db.prepare('SELECT * FROM resources WHERE project_id = ? ORDER BY id').all(pid) as Row[]).map((r) => ({
      id: n(r.id),
      name: s(r.name),
      building: s(r.building),
      appliesTo: (s(r.applies_to) || 'cross_floor') as ResourceScope,
      capacity: n(r.capacity),
      windows: JSON.parse(s(r.windows) || '[]') as CapacityWindow[],
      note: s(r.note),
    }));
  }
  saveResource(pid: number, x: Partial<SharedResource> & { id?: number }): SharedResource {
    const windows = (Array.isArray(x.windows) ? x.windows : []).map((w) => ({ start: s(w.start), end: s(w.end), capacity: Math.max(0, Math.floor(n(w.capacity))) }));
    const vals = [
      s(x.name).slice(0, 100) || '공유 자원',
      s(x.building),
      x.appliesTo === 'all' ? 'all' : 'cross_floor',
      Math.max(0, Math.floor(n(x.capacity))),
      JSON.stringify(windows),
      s(x.note),
    ];
    const id = tx(this.db, () => {
      let id = x.id;
      if (id) this.db.prepare('UPDATE resources SET name=?, building=?, applies_to=?, capacity=?, windows=?, note=? WHERE id=? AND project_id=?').run(...vals, id, pid);
      else id = Number(this.db.prepare('INSERT INTO resources(name, building, applies_to, capacity, windows, note, project_id) VALUES (?,?,?,?,?,?,?)').run(...vals, pid).lastInsertRowid);
      this.bumpRev(pid);
      return id;
    });
    return this.listResources(pid).find((r) => r.id === id)!;
  }
  deleteResource(pid: number, id: number): void {
    tx(this.db, () => {
      this.db.prepare('DELETE FROM resources WHERE id = ? AND project_id = ?').run(id, pid);
      this.bumpRev(pid);
    });
  }

  // ---- empty seats
  listEmptySeats(pid: number): Seat[] {
    return (this.db.prepare('SELECT * FROM empty_seats WHERE project_id = ? ORDER BY id').all(pid) as Row[]).map((r) => ({
      building: s(r.building),
      floor: s(r.floor),
      zone: s(r.zone),
      number: s(r.number),
    }));
  }
  replaceEmptySeats(pid: number, seats: Seat[]): void {
    tx(this.db, () => {
      this.db.prepare('DELETE FROM empty_seats WHERE project_id = ?').run(pid);
      const st = this.db.prepare('INSERT INTO empty_seats(project_id, building, floor, zone, number) VALUES (?,?,?,?,?)');
      for (const x of seats) st.run(pid, s(x.building).trim(), s(x.floor).trim(), s(x.zone).trim(), s(x.number).trim());
      this.bumpRev(pid);
    });
  }

  /** 여러 직원을 한 번에 고친다(도면에서 끌어 놓기). 없는 직원은 건너뛴다 */
  patchEmployees(pid: number, patches: { id: number; patch: Partial<EmployeeInput> }[]): number {
    return tx(this.db, () => {
      let n = 0;
      const now = Date.now();
      for (const { id, patch } of patches) {
        const c = cleanEmployee(patch);
        const cols = EMP_COLS.filter(([k]) => k in c && k !== 'rowNo');
        if (!cols.length) continue;
        n += Number(
          this.db
            .prepare(`UPDATE employees SET ${cols.map(([, col]) => `${col} = ?`).join(', ')}, updated_at = ? WHERE id = ? AND project_id = ?`)
            .run(...cols.map(([k]) => (c as Record<string, string | number | null>)[k]), now, id, pid).changes,
        );
      }
      if (n) this.bumpRev(pid);
      return n;
    });
  }

  /** 도면에서 좌석 이름이 바뀌면 배치표의 좌석도 바꾼다 */
  renameSeats(pid: number, renames: Map<string, Seat>): number {
    if (!renames.size) return 0;
    const patches: { id: number; patch: Partial<EmployeeInput> }[] = [];
    for (const e of this.listEmployees(pid)) {
      const patch: Partial<EmployeeInput> = {};
      const cur = curSeatRaw(e);
      const next = newSeatRaw(e);
      const c = seatComplete(cur) ? renames.get(seatKey(cur)) : undefined;
      const nx = seatComplete(next) ? renames.get(seatKey(next)) : undefined;
      if (c) Object.assign(patch, { curBuilding: c.building, curFloor: c.floor, curZone: c.zone, curNumber: c.number });
      if (nx) Object.assign(patch, { newBuilding: nx.building, newFloor: nx.floor, newZone: nx.zone, newNumber: nx.number });
      if (c || nx) patches.push({ id: e.id, patch });
    }
    return patches.length ? this.patchEmployees(pid, patches) : 0;
  }

  // ---- floor plans
  private toFloorPlan(r: Row): FloorPlan {
    return {
      id: n(r.id),
      projectId: n(r.project_id),
      building: s(r.building),
      floor: s(r.floor),
      doc: { ...emptyDoc(), ...(JSON.parse(s(r.doc)) as Partial<FloorPlanDoc>) },
      rev: n(r.rev),
      bgRev: r.bg_mime == null ? 0 : n(r.bg_rev),
      bgMime: r.bg_mime == null ? null : s(r.bg_mime),
      updatedAt: n(r.updated_at),
    };
  }
  private static FP_COLS = 'id, project_id, building, floor, doc, rev, bg_mime, bg_rev, updated_at';
  listFloorPlans(pid: number): FloorPlan[] {
    return (this.db.prepare(`SELECT ${Repo.FP_COLS} FROM floor_plans WHERE project_id = ? ORDER BY id`).all(pid) as Row[]).map((r) => this.toFloorPlan(r));
  }
  getFloorPlan(id: number): FloorPlan | null {
    const r = this.db.prepare(`SELECT ${Repo.FP_COLS} FROM floor_plans WHERE id = ?`).get(id) as Row | undefined;
    return r ? this.toFloorPlan(r) : null;
  }
  createFloorPlan(pid: number, building: string, floor: string, doc: FloorPlanDoc, bg?: { mime: string; data: Uint8Array } | null): FloorPlan {
    const r = this.db
      .prepare('INSERT INTO floor_plans(project_id, building, floor, doc, bg_mime, bg_data, bg_rev, updated_at) VALUES (?,?,?,?,?,?,?,?)')
      .run(pid, building, floor, JSON.stringify(doc), bg?.mime ?? null, bg?.data ?? null, bg ? 1 : 0, Date.now());
    return this.getFloorPlan(Number(r.lastInsertRowid))!;
  }
  saveFloorPlan(id: number, building: string, floor: string, doc: FloorPlanDoc): FloorPlan {
    this.db.prepare('UPDATE floor_plans SET building = ?, floor = ?, doc = ?, rev = rev + 1, updated_at = ? WHERE id = ?').run(building, floor, JSON.stringify(doc), Date.now(), id);
    return this.getFloorPlan(id)!;
  }
  setFloorBackground(id: number, bg: { mime: string; data: Uint8Array } | null, doc: FloorPlanDoc): FloorPlan {
    this.db
      .prepare('UPDATE floor_plans SET bg_mime = ?, bg_data = ?, bg_rev = bg_rev + 1, doc = ?, rev = rev + 1, updated_at = ? WHERE id = ?')
      .run(bg?.mime ?? null, bg?.data ?? null, JSON.stringify(doc), Date.now(), id);
    return this.getFloorPlan(id)!;
  }
  getFloorBackground(id: number): { mime: string; data: Uint8Array } | null {
    const r = this.db.prepare('SELECT bg_mime, bg_data FROM floor_plans WHERE id = ?').get(id) as Row | undefined;
    if (!r || r.bg_mime == null || r.bg_data == null) return null;
    return { mime: s(r.bg_mime), data: r.bg_data as Uint8Array };
  }
  deleteFloorPlan(id: number): void {
    this.db.prepare('DELETE FROM floor_plans WHERE id = ?').run(id);
  }

  // ---- plans
  private toPlan(r: Row): Plan {
    const data = JSON.parse(s(r.data)) as Pick<Plan, 'items' | 'metrics' | 'cycles' | 'delays' | 'generatedAt' | 'slotMinutes'>;
    return {
      id: n(r.id),
      projectId: n(r.project_id),
      version: n(r.version),
      status: s(r.status) as PlanStatus,
      kind: s(r.kind) as PlanKind,
      label: s(r.label),
      basePlanId: r.base_plan_id == null ? null : n(r.base_plan_id),
      inputRev: n(r.input_rev),
      createdAt: n(r.created_at),
      confirmedAt: r.confirmed_at == null ? null : n(r.confirmed_at),
      ...data,
    };
  }
  listPlans(pid: number): PlanSummary[] {
    return (this.db.prepare('SELECT * FROM plans WHERE project_id = ? ORDER BY version DESC').all(pid) as Row[]).map((r) => {
      const p = this.toPlan(r);
      return {
        id: p.id,
        version: p.version,
        status: p.status,
        kind: p.kind,
        label: p.label,
        createdAt: p.createdAt,
        confirmedAt: p.confirmedAt,
        inputRev: p.inputRev,
        metrics: p.metrics,
      };
    });
  }
  getPlan(id: number): Plan | null {
    const r = this.db.prepare('SELECT * FROM plans WHERE id = ?').get(id) as Row | undefined;
    return r ? this.toPlan(r) : null;
  }
  getPlanByStatus(pid: number, status: PlanStatus): Plan | null {
    const r = this.db.prepare('SELECT * FROM plans WHERE project_id = ? AND status = ? ORDER BY version DESC LIMIT 1').get(pid, status) as Row | undefined;
    return r ? this.toPlan(r) : null;
  }
  insertDraft(pid: number, p: Omit<Plan, 'id' | 'version' | 'status' | 'createdAt' | 'confirmedAt' | 'projectId'>): Plan {
    const id = tx(this.db, () => {
      this.db.prepare("UPDATE plans SET status = 'archived' WHERE project_id = ? AND status = 'draft'").run(pid);
      const v = this.db.prepare('SELECT COALESCE(MAX(version), 0) + 1 AS v FROM plans WHERE project_id = ?').get(pid) as Row;
      const data = { items: p.items, metrics: p.metrics, cycles: p.cycles, delays: p.delays, generatedAt: p.generatedAt, slotMinutes: p.slotMinutes };
      return Number(
        this.db
          .prepare('INSERT INTO plans(project_id, version, status, kind, label, base_plan_id, input_rev, created_at, data) VALUES (?,?,?,?,?,?,?,?,?)')
          .run(pid, n(v.v), 'draft', p.kind, p.label, p.basePlanId, p.inputRev, Date.now(), JSON.stringify(data)).lastInsertRowid,
      );
    });
    return this.getPlan(id)!;
  }
  savePlanData(p: Plan): void {
    const data = { items: p.items, metrics: p.metrics, cycles: p.cycles, delays: p.delays, generatedAt: p.generatedAt, slotMinutes: p.slotMinutes };
    this.db.prepare('UPDATE plans SET data = ? WHERE id = ?').run(JSON.stringify(data), p.id);
  }
  confirmPlan(p: Plan): Plan {
    tx(this.db, () => {
      this.db.prepare("UPDATE plans SET status = 'archived' WHERE project_id = ? AND status = 'active'").run(p.projectId);
      this.db.prepare("UPDATE plans SET status = 'active', confirmed_at = ? WHERE id = ?").run(Date.now(), p.id);
    });
    return this.getPlan(p.id)!;
  }
  archivePlan(id: number): void {
    this.db.prepare("UPDATE plans SET status = 'archived' WHERE id = ?").run(id);
  }

  // ---- progress
  getProgress(pid: number): Map<number, Progress> {
    const rows = this.db.prepare('SELECT * FROM progress WHERE project_id = ?').all(pid) as Row[];
    return new Map(
      rows.map((r) => [
        n(r.employee_id),
        {
          employeeId: n(r.employee_id),
          vacatedAt: r.vacated_at == null ? null : n(r.vacated_at),
          vacatedBy: r.vacated_by == null ? null : s(r.vacated_by),
          movedInAt: r.moved_in_at == null ? null : n(r.moved_in_at),
          movedInBy: r.moved_in_by == null ? null : s(r.moved_in_by),
        },
      ]),
    );
  }
  setProgress(pid: number, eid: number, field: 'vacated' | 'movedIn', at: number | null, actor: string, note: string, now: number): void {
    tx(this.db, () => {
      this.db.prepare('INSERT INTO progress(project_id, employee_id, updated_at) VALUES (?,?,?) ON CONFLICT(employee_id) DO NOTHING').run(pid, eid, now);
      const col = field === 'vacated' ? 'vacated' : 'moved_in';
      this.db.prepare(`UPDATE progress SET ${col}_at = ?, ${col}_by = ?, updated_at = ? WHERE employee_id = ?`).run(at, at === null ? null : actor, now, eid);
      this.db
        .prepare('INSERT INTO progress_log(project_id, employee_id, field, value, actor, at, note) VALUES (?,?,?,?,?,?,?)')
        .run(pid, eid, field, at, actor, now, note.slice(0, 300));
    });
  }
  progressLog(eid: number): { field: string; value: number | null; actor: string; at: number; note: string }[] {
    return (this.db.prepare('SELECT * FROM progress_log WHERE employee_id = ? ORDER BY id DESC LIMIT 50').all(eid) as Row[]).map((r) => ({
      field: s(r.field),
      value: r.value == null ? null : n(r.value),
      actor: s(r.actor),
      at: n(r.at),
      note: s(r.note),
    }));
  }
  resetProgress(pid: number): void {
    tx(this.db, () => {
      this.db.prepare('DELETE FROM progress WHERE project_id = ?').run(pid);
      this.db.prepare('DELETE FROM progress_log WHERE project_id = ?').run(pid);
    });
  }
}

export function emptyInput(): EmployeeInput {
  return {
    empNo: '',
    name: '',
    dept: '',
    kindInput: '',
    curBuilding: '',
    curFloor: '',
    curZone: '',
    curNumber: '',
    newBuilding: '',
    newFloor: '',
    newZone: '',
    newNumber: '',
    unavailableText: '',
    mandatoryText: '',
    stagingPref: 'auto',
    note: '',
    rowNo: null,
  };
}
