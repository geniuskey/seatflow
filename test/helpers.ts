import type { PlanningData } from '../shared/planning.ts';
import { localToEpoch } from '../shared/time.ts';
import type { Employee, Plan, Project, ProjectSettings, SharedResource, StagingArea } from '../shared/types.ts';

export const TZ = 'Asia/Seoul';
export const DAY = '2026-12-12';

export function at(hhmm: string, day = DAY): number {
  return localToEpoch(`${day}T${hhmm}`, TZ);
}

export function settings(over: Partial<ProjectSettings> = {}): ProjectSettings {
  return {
    timezone: TZ,
    slotMinutes: 15,
    graceMinutes: 0,
    windows: [{ start: `${DAY}T09:00`, end: `${DAY}T18:00` }],
    rehearsal: false,
    clockOffsetMs: 0,
    ...over,
  };
}

export function project(over: Partial<ProjectSettings> = {}): Project {
  return { id: 1, name: '테스트 이사', createdAt: 0, updatedAt: 0, dataRev: 1, settings: settings(over) };
}

let nextId = 1;
/** seat: '건물|층|구역|번호' 또는 null */
export function emp(name: string, cur: string | null, next: string | null, extra: Partial<Employee> = {}): Employee {
  const id = extra.id ?? nextId++;
  const [cb, cf, cz, cn] = cur ? cur.split('|') : ['', '', '', ''];
  const [nb, nf, nz, nn] = next ? next.split('|') : ['', '', '', ''];
  return {
    id,
    empNo: `E${String(id).padStart(4, '0')}`,
    name,
    dept: '',
    kindInput: '',
    curBuilding: cb,
    curFloor: cf,
    curZone: cz,
    curNumber: cn,
    newBuilding: nb,
    newFloor: nf,
    newZone: nz,
    newNumber: nn,
    unavailableText: '',
    mandatoryText: '',
    stagingPref: 'auto',
    note: '',
    rowNo: id + 1,
    token: `t${id}`,
    ...extra,
  };
}

export function resetIds(): void {
  nextId = 1;
}

export function area(id: number, name: string, building: string, floor: string, capacity: number): StagingArea {
  return { id, name, building, floor, zone: '', capacity, note: '' };
}

export function elevator(id: number, building: string, capacity: number, windows: SharedResource['windows'] = []): SharedResource {
  return { id, name: `${building} 엘리베이터`, building, appliesTo: 'cross_floor', capacity, windows, note: '' };
}

export function data(employees: Employee[], over: Partial<PlanningData> = {}): PlanningData {
  return { project: project(), employees, areas: [], resources: [], emptySeats: [], ...over };
}

export function asPlan(projectId: number, gen: { items: Plan['items']; metrics: Plan['metrics']; cycles: Plan['cycles'] }, slotMinutes = 15): Plan {
  return {
    id: 1,
    projectId,
    version: 1,
    status: 'active',
    kind: 'initial',
    label: '테스트',
    basePlanId: null,
    createdAt: 0,
    confirmedAt: 0,
    inputRev: 1,
    generatedAt: 0,
    slotMinutes,
    delays: [],
    items: gen.items,
    metrics: gen.metrics,
    cycles: gen.cycles,
  };
}

export function byName(employees: Employee[], name: string): Employee {
  const e = employees.find((x) => x.name === name);
  if (!e) throw new Error(`no employee ${name}`);
  return e;
}
