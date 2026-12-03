// 도메인 공용 타입. 서버와 웹 화면이 함께 사용한다.

/** move: 기존 좌석 → 새 좌석, new: 신규 입주, leave: 기존 좌석 비움만, stay: 이동 없음 */
export type EmployeeKind = 'move' | 'new' | 'leave' | 'stay';
export type ParticipantKind = 'move' | 'new' | 'leave';

/** auto: 필요하면 임시 적치 대상이 될 수 있음, force: 반드시 임시 적치 경유, forbid: 임시 적치 불가 */
export type StagingPref = 'auto' | 'force' | 'forbid';

export interface Seat {
  building: string;
  floor: string;
  zone: string;
  number: string;
}

/** epoch ms, [start, end) */
export interface Interval {
  start: number;
  end: number;
}

export interface Employee {
  id: number;
  empNo: string;
  name: string;
  dept: string;
  /** 엑셀/화면에서 입력한 구분 원문 (비어 있으면 좌석 정보로 판단) */
  kindInput: string;
  curBuilding: string;
  curFloor: string;
  curZone: string;
  curNumber: string;
  newBuilding: string;
  newFloor: string;
  newZone: string;
  newNumber: string;
  /** 이동 불가 시간. 예: "2026-12-12 12:00~13:00, 15:00~15:30" */
  unavailableText: string;
  /** 반드시 지켜야 하는 이동 시간. 예: "2026-12-12 10:00~11:00" */
  mandatoryText: string;
  stagingPref: StagingPref;
  note: string;
  /** 엑셀에서 가져온 경우 원본 행 번호 */
  rowNo: number | null;
  /** 직원 개인 안내 화면 접근 토큰 */
  token: string;
}

export type EmployeeInput = Omit<Employee, 'id' | 'token'>;

/** 프로젝트 시간대 기준 벽시계 시각 'YYYY-MM-DDTHH:mm' */
export interface TimeWindow {
  start: string;
  end: string;
}

export interface ProjectSettings {
  timezone: string;
  slotMinutes: number;
  /** 예정 시각이 지난 뒤 지연으로 판정하기까지의 유예(분) */
  graceMinutes: number;
  windows: TimeWindow[];
  /** 리허설 모드: 가상 시각으로 당일 진행을 미리 연습 */
  rehearsal: boolean;
  clockOffsetMs: number;
}

export interface Project {
  id: number;
  name: string;
  createdAt: number;
  updatedAt: number;
  dataRev: number;
  settings: ProjectSettings;
}

export interface StagingArea {
  id: number;
  name: string;
  building: string;
  floor: string;
  zone: string;
  capacity: number;
  note: string;
}

/** cross_floor: 층/건물을 넘나드는 이동만 사용(엘리베이터), all: 모든 이동이 사용(운반 인력, 카트 등) */
export type ResourceScope = 'cross_floor' | 'all';

export interface CapacityWindow {
  start: string;
  end: string;
  capacity: number;
}

export interface SharedResource {
  id: number;
  name: string;
  /** 비어 있으면 모든 건물에 적용 */
  building: string;
  appliesTo: ResourceScope;
  /** 시간대별 한도가 따로 없을 때의 동시 이용 한도(시간대당 이동 수) */
  capacity: number;
  windows: CapacityWindow[];
  note: string;
}

export type Severity = 'error' | 'warning';

export type IssueCode =
  | 'MISSING_EMP_NO'
  | 'MISSING_NAME'
  | 'DUP_EMP_NO'
  | 'SEAT_PARTIAL'
  | 'NO_SEAT'
  | 'KIND_INVALID'
  | 'KIND_MISMATCH'
  | 'DUP_CUR_SEAT'
  | 'DUP_NEW_SEAT'
  | 'STAY_SEAT_TAKEN'
  | 'BAD_TIME'
  | 'TIME_OUTSIDE_WINDOWS'
  | 'EMPTY_SEAT_OCCUPIED'
  | 'TARGET_NOT_REGISTERED'
  | 'SEAT_NOT_ON_PLAN'
  | 'STAGING_PREF_INVALID'
  | 'NO_WINDOWS';

export interface Issue {
  severity: Severity;
  code: IssueCode;
  message: string;
  employeeIds: number[];
  rowNos: (number | null)[];
  field?: string;
}

export type PlanMode = 'direct' | 'staged' | 'blocked';

export type BlockCode =
  | 'NO_TIME'
  | 'CYCLE_NO_STAGING'
  | 'PIN_CONFLICT'
  | 'CASCADE'
  | 'OUT_OF_TIME'
  | 'WINDOW_MISSED'
  | 'CAPACITY'
  | 'STAGING_FULL';

export interface PlanItem {
  employeeId: number;
  kind: ParticipantKind;
  mode: PlanMode;
  /** 기존 좌석 비움 예정 (직접 이동은 이동 시간대, 임시 적치는 적치 공간 반입 시간대) */
  vacateStart: number | null;
  vacateEnd: number | null;
  /** 새 좌석으로 짐을 옮길 수 있는 예정 시간대 */
  moveInStart: number | null;
  moveInEnd: number | null;
  stagingAreaId: number | null;
  pinned: boolean;
  /** 이 직원의 새 좌석을 현재 쓰고 있어 먼저 비워야 하는 직원 */
  blockerId: number | null;
  reasonCode: BlockCode | null;
  reason: string | null;
  /** 막힘의 근본 원인 직원 */
  rootId: number | null;
  /** 전체 이동 순서(1부터) */
  seq: number;
  from: Seat | null;
  to: Seat | null;
}

export interface PlanMetrics {
  participants: number;
  scheduled: number;
  blocked: number;
  staged: number;
  startAt: number | null;
  endAt: number | null;
  maxWaitMinutes: number;
  slotMinutes: number;
  cycles: number;
}

export interface CycleInfo {
  /** 순서대로 memberIds[i]가 memberIds[i+1]의 자리를 기다린다(마지막은 첫 번째를 기다림) */
  memberIds: number[];
  stagedId: number | null;
  stagingAreaId: number | null;
  blocked: boolean;
  reason: string | null;
}

export type PlanStatus = 'draft' | 'active' | 'archived';
export type PlanKind = 'initial' | 'delay';

export interface DelayInput {
  employeeId: number;
  minutes: number;
}

export interface Plan {
  id: number;
  projectId: number;
  version: number;
  status: PlanStatus;
  kind: PlanKind;
  label: string;
  basePlanId: number | null;
  createdAt: number;
  confirmedAt: number | null;
  /** 계획 생성에 사용한 기준 데이터 버전(project.dataRev) */
  inputRev: number;
  /** 지연 재조정 시 기준 시각 */
  generatedAt: number;
  slotMinutes: number;
  delays: DelayInput[];
  items: PlanItem[];
  metrics: PlanMetrics;
  cycles: CycleInfo[];
}

export interface PlanSummary {
  id: number;
  version: number;
  status: PlanStatus;
  kind: PlanKind;
  label: string;
  createdAt: number;
  confirmedAt: number | null;
  inputRev: number;
  metrics: PlanMetrics;
}

export interface Progress {
  employeeId: number;
  vacatedAt: number | null;
  vacatedBy: string | null;
  movedInAt: number | null;
  movedInBy: string | null;
}

export type LiveStatus =
  | 'done'
  | 'in_progress'
  | 'staged'
  | 'ready'
  | 'waiting'
  | 'delayed'
  | 'scheduled'
  | 'unplanned';

/** move: 기존 자리 비우고 새 자리로 바로 이동, vacate: 자리 비움(임시 적치 반입 또는 비우기만), moveIn: 새 자리로 반입 */
export type LiveStep = 'move' | 'vacate' | 'moveIn';

export type WaitReason = 'seat' | 'capacity' | 'staging' | 'window';

export interface LiveEmployee {
  employeeId: number;
  status: LiveStatus;
  step: LiveStep | null;
  stepStart: number | null;
  stepEnd: number | null;
  waitReason: WaitReason | null;
  /** 비워지기를 기다리는 좌석과 그 좌석의 현재 사용자 */
  waitingSeat: Seat | null;
  waitingForId: number | null;
  /** 연쇄 대기의 근본 원인(지연 중인 직원) */
  rootCauseId: number | null;
  /** 혼잡으로 대기 중인 자원 이름 */
  capacityName: string | null;
  overdueMinutes: number;
  vacatedAt: number | null;
  movedInAt: number | null;
}

export interface DelayInfo {
  employeeId: number;
  step: LiveStep;
  causeSeat: Seat | null;
  scheduledEnd: number;
  overdueMinutes: number;
  affectedIds: number[];
}

export interface LiveSnapshot {
  now: number;
  planId: number | null;
  planVersion: number | null;
  counts: Record<LiveStatus, number>;
  employees: LiveEmployee[];
  delays: DelayInfo[];
  inWindow: boolean;
  currentSlot: Interval | null;
  resourceUse: { id: number; name: string; inUse: number; capacity: number }[];
  stagingUse: { id: number; name: string; inUse: number; capacity: number }[];
}
