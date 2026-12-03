import { useEffect, useMemo, useState } from 'react';
import { ApiError, download, patch, post } from '../api.ts';
import { confirmDialog, Empty, ErrorBox, Link, Meter, Modal, navigate, Spinner, Stat, useAction, useApi, useQueryParam, useToast } from '../lib.tsx';
import { useProject, useProjectEvents } from './ProjectShell.tsx';
import type { RosterData } from './Roster.tsx';
import { MODE_LABEL, OP_LABEL, planOps, type PlanOp, type SlotUsage } from '../../../shared/timeline.ts';
import type { ItemChange, Violation } from '../../../shared/planning.ts';
import { KIND_LABEL, locLabel, seatLabel } from '../../../shared/seats.ts';
import { fmtDate, fmtDateTime, fmtRange, fmtTime } from '../../../shared/time.ts';
import type { BlockCode, Employee, Interval, Issue, Plan, PlanItem, PlanSummary, SharedResource, StagingArea } from '../../../shared/types.ts';

export interface PlanDetail {
  plan: Plan;
  compareTo: { id: number; version: number; status: Plan['status'] } | null;
  changes: ItemChange[];
  violations: Violation[];
  stale: boolean;
  usage: SlotUsage[];
  slots: Interval[];
  affectedIds?: number[];
}

export const BLOCK_LABEL: Record<BlockCode, string> = {
  NO_TIME: '가능한 시간 없음',
  CYCLE_NO_STAGING: '순환 · 적치 공간 없음',
  PIN_CONFLICT: '고정 일정과 충돌',
  CASCADE: '앞 사람 미배정',
  OUT_OF_TIME: '시간 부족',
  WINDOW_MISSED: '가능 시간이 먼저 끝남',
  CAPACITY: '자원 한도 초과',
  STAGING_FULL: '적치 공간 부족',
};

const PLAN_STATUS: Record<Plan['status'], [string, string]> = {
  draft: ['초안', 'warn'],
  active: ['확정', 'ok'],
  archived: ['보관', ''],
};

/** 계획 항목의 일정 한 줄 요약 */
export function itemWhen(it: PlanItem | null, tz: string): string {
  if (!it) return '계획에 없음';
  if (it.mode === 'blocked') return '배정 불가';
  if (it.mode === 'staged') return `적치 반입 ${fmtTime(it.vacateStart, tz)} → 새 자리 ${fmtTime(it.moveInStart, tz)}`;
  return fmtRange(it.vacateStart ?? it.moveInStart, it.vacateEnd ?? it.moveInEnd, tz);
}

export interface Names {
  emp: (id: number | null | undefined) => string;
  area: (id: number | null | undefined) => string;
}

export function useNames(employees: Pick<Employee, 'id' | 'name' | 'empNo'>[] | undefined, areas: StagingArea[] | undefined): Names {
  return useMemo(() => {
    // 동명이인은 사번을 붙여 구분
    const count = new Map<string, number>();
    for (const x of employees ?? []) count.set(x.name, (count.get(x.name) ?? 0) + 1);
    const e = new Map((employees ?? []).map((x) => [x.id, (count.get(x.name) ?? 0) > 1 && x.empNo ? `${x.name}(${x.empNo})` : x.name]));
    const a = new Map((areas ?? []).map((x) => [x.id, x.name]));
    return {
      emp: (id) => (id == null ? '' : (e.get(id) ?? `#${id}`)),
      area: (id) => (id == null ? '' : (a.get(id) ?? '(삭제된 적치 공간)')),
    };
  }, [employees, areas]);
}

export function PlanPage({ planId }: { planId: number | null }) {
  const { project } = useProject();
  const pid = project.id;
  const tz = project.settings.timezone;
  const toast = useToast();
  const list = useApi<{ plans: PlanSummary[]; dataRev: number }>(`/api/projects/${pid}/plans`);
  const roster = useApi<RosterData>(`/api/projects/${pid}/employees`);
  const cond = useApi<{ areas: StagingArea[]; resources: SharedResource[] }>(`/api/projects/${pid}/conditions`);
  const plans = list.data?.plans ?? [];
  const draft = plans.find((p) => p.status === 'draft');
  const active = plans.find((p) => p.status === 'active');
  const selId = planId ?? draft?.id ?? active?.id ?? null;
  const detail = useApi<PlanDetail>(selId ? `/api/plans/${selId}` : null);
  const names = useNames(roster.data?.employees, cond.data?.areas);
  const [genIssues, setGenIssues] = useState<Issue[] | null>(null);
  const { busy, run } = useAction();
  const [working, setWorking] = useState<'' | 'gen' | 'confirm'>('');

  useProjectEvents((t) => {
    if (t === 'plan') {
      list.reload();
      detail.reload();
    } else if (t === 'data') {
      roster.reload();
      cond.reload();
      list.reload();
      detail.reload();
    }
  });

  const generate = (basePlanId: number | null, keepPins = true) => {
    setWorking('gen');
    return run(async () => {
      try {
        const r = await post<PlanDetail>(`/api/projects/${pid}/plans`, { basePlanId, keepPins });
        list.reload();
        navigate(`/p/${pid}/plan/${r.plan.id}`);
        const m = r.plan.metrics;
        toast(m.blocked ? `계산했습니다. 배정하지 못한 직원이 ${m.blocked}명 있습니다.` : `계산했습니다. ${m.scheduled}명 모두 배정했습니다.`);
      } catch (e) {
        if (e instanceof ApiError && e.status === 422 && Array.isArray(e.data.issues)) setGenIssues(e.data.issues as Issue[]);
        else throw e;
      }
    }).finally(() => setWorking(''));
  };

  const confirm = (plan: Plan) => {
    const msg =
      plan.kind === 'delay'
        ? `v${plan.version} 재조정안을 확정할까요? 영향을 받는 직원 화면의 일정이 바로 바뀝니다.`
        : `v${plan.version}을 확정할까요? 확정하면 직원 안내 화면에 이 일정이 나갑니다.`;
    if (!confirmDialog(msg)) return;
    setWorking('confirm');
    void run(async () => {
      try {
        await post(`/api/plans/${plan.id}/confirm`, {});
      } catch (e) {
        if (!(e instanceof ApiError) || e.data.code !== 'HAS_BLOCKED') throw e;
        if (!confirmDialog(`${e.message} 이 직원들은 ‘일정 미정’으로 안내됩니다. 그래도 확정할까요?`)) return;
        await post(`/api/plans/${plan.id}/confirm`, { force: true });
      }
      toast('확정했습니다. 직원 안내 화면에 반영됩니다.');
      list.reload();
      detail.reload();
    }).finally(() => setWorking(''));
  };

  const discard = (plan: Plan) => {
    if (!confirmDialog(`v${plan.version} 초안을 버릴까요?`)) return;
    void run(async () => {
      await post(`/api/plans/${plan.id}/discard`);
      list.reload();
      navigate(`/p/${pid}/plan`);
    }, '초안을 버렸습니다.');
  };

  const d = detail.data && detail.data.plan.projectId === pid ? detail.data : null;
  const plan = d?.plan ?? null;
  const roErr = roster.data?.errorCount ?? 0;

  return (
    <main className="page">
      <div className="page-head">
        <div className="grow">
          <h1>이동 계획</h1>
          <div className="sub">누가 언제 자리를 비우고 언제 새 자리로 들어가는지 계산합니다. 확인하고 고친 뒤 확정하면 직원 화면에 나갑니다.</div>
        </div>
        {plans.length > 0 && (
          <select className="input" value={selId ?? ''} onChange={(e) => navigate(`/p/${pid}/plan/${e.target.value}`)} style={{ maxWidth: 340 }}>
            {plans.map((p) => (
              <option key={p.id} value={p.id}>
                v{p.version} · {PLAN_STATUS[p.status][0]} · {p.label}
              </option>
            ))}
          </select>
        )}
        {plan?.status === 'draft' && (
          <>
            <button className="btn" disabled={busy} onClick={() => generate(plan.id, true)} title="고정한 일정은 그대로 두고 나머지를 다시 계산합니다">
              {working === 'gen' ? <Spinner /> : null} 다시 계산
            </button>
            <button className="btn danger" disabled={busy} onClick={() => discard(plan)}>
              버리기
            </button>
            <button className="btn primary" disabled={busy || d!.stale} onClick={() => confirm(plan)}>
              {working === 'confirm' ? <Spinner /> : null} 확정
            </button>
          </>
        )}
        {plan && plan.status !== 'draft' && !draft && (
          <button className="btn primary" disabled={busy} onClick={() => generate(active?.id ?? null, true)}>
            {working === 'gen' ? <Spinner /> : null} {active ? '새 초안 만들기' : '계획 만들기'}
          </button>
        )}
        {plan && (
          <button className="btn" onClick={() => download(`/api/plans/${plan.id}/export.xlsx`)}>
            엑셀 내려받기
          </button>
        )}
      </div>

      <ErrorBox error={list.error ?? detail.error} />

      {list.data && plans.length === 0 && (
        <div className="panel">
          <div className="panel-body col" style={{ alignItems: 'center', padding: 40, textAlign: 'center' }}>
            <div className="strong" style={{ fontSize: 17 }}>
              아직 계획이 없습니다
            </div>
            <div className="muted">배치표·조건을 바탕으로 비울 순서, 동시에 이동할 사람, 임시 적치가 필요한 순환을 계산합니다.</div>
            {roErr > 0 && (
              <div className="notice danger">
                배치표에 고쳐야 할 문제가 {roErr}건 있습니다. <Link to={`/p/${pid}/roster?filter=errors`}>배치표에서 고치기</Link>
              </div>
            )}
            {project.settings.windows.length === 0 && (
              <div className="notice warn">
                이사 가능 시간이 없습니다. <Link to={`/p/${pid}/conditions`}>조건에서 추가</Link>
              </div>
            )}
            <button className="btn primary lg" disabled={busy} onClick={() => generate(null)}>
              {working === 'gen' ? <Spinner /> : null} 계획 만들기
            </button>
          </div>
        </div>
      )}

      {d && plan && (
        <>
          <PlanBanners d={d} draft={draft} active={active} pid={pid} tz={tz} onRegenerate={() => generate(plan.id, true)} busy={busy} />
          <Metrics plan={plan} tz={tz} />
          <PlanTabs d={d} names={names} pid={pid} areas={cond.data?.areas ?? []} resources={cond.data?.resources ?? []} employees={roster.data?.employees ?? []} onSaved={detail.setData} />
        </>
      )}
      {selId && !d && !detail.error && (
        <div className="empty">
          <Spinner />
        </div>
      )}
      {genIssues && <GenIssuesDialog issues={genIssues} pid={pid} onClose={() => setGenIssues(null)} />}
    </main>
  );
}

function PlanBanners(props: { d: PlanDetail; draft?: PlanSummary; active?: PlanSummary; pid: number; tz: string; onRegenerate: () => void; busy: boolean }) {
  const { d, draft, pid, tz } = props;
  const p = d.plan;
  return (
    <div className="col" style={{ marginBottom: 14 }}>
      {d.stale && p.status !== 'archived' && (
        <div className="notice warn row">
          <span className="grow">이 계획을 만든 뒤 배치표나 조건이 바뀌었습니다. {p.status === 'draft' ? '확정하려면 다시 계산하세요.' : '새 초안을 만들어 반영하세요.'}</span>
          {p.status === 'draft' && (
            <button className="btn sm" disabled={props.busy} onClick={props.onRegenerate}>
              다시 계산
            </button>
          )}
        </div>
      )}
      {p.status === 'draft' && p.kind === 'delay' && (
        <div className="notice info">
          {fmtDateTime(p.generatedAt, tz)} 기준 이사 진행 기록을 반영한 재조정안입니다. 완료·이동 중인 직원과 영향을 받지 않는 직원의 일정은 그대로 두고, 영향을 받는 직원만 다시 배정했습니다.
        </div>
      )}
      {p.status === 'active' && (
        <div className="notice ok">
          확정된 계획입니다 ({fmtDateTime(p.confirmedAt, tz)}). 직원 안내 화면과 당일 현황이 이 계획을 따릅니다.
          {draft && (
            <>
              {' '}
              새 초안 <Link to={`/p/${pid}/plan/${draft.id}`}>v{draft.version}</Link>이 있습니다.
            </>
          )}
        </div>
      )}
      {p.status === 'archived' && <div className="notice">보관된 계획입니다(읽기 전용).</div>}
      {d.compareTo && p.status === 'draft' && (
        <div className="small muted">
          {d.compareTo.status === 'active' ? '확정된' : ''} v{d.compareTo.version}과 비교해 {d.changes.length}명의 일정이 다릅니다.
        </div>
      )}
      {d.violations.length > 0 && (
        <div className="notice danger">
          <div className="strong">제약을 어기는 일정 {d.violations.length}건 — 확정할 수 없습니다.</div>
          <ul style={{ margin: '6px 0 0', paddingLeft: 18 }}>
            {d.violations.slice(0, 8).map((v, i) => (
              <li key={i}>{v.message}</li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}

function Metrics({ plan, tz }: { plan: Plan; tz: string }) {
  const m = plan.metrics;
  const days = m.startAt && m.endAt && fmtDate(m.startAt, tz) !== fmtDate(m.endAt - 1, tz);
  return (
    <div className="stats" style={{ marginBottom: 16 }}>
      <Stat label="대상" value={m.participants.toLocaleString()} hint="이동·신규·비우기만" />
      <Stat label="배정" value={m.scheduled.toLocaleString()} tone="ok" />
      <Stat label="배정 불가" value={m.blocked.toLocaleString()} tone={m.blocked ? 'danger' : undefined} hint={m.blocked ? '원인은 아래 목록' : '없음'} />
      <Stat label="두 번 이동(임시 적치)" value={m.staged.toLocaleString()} tone={m.staged ? 'warn' : undefined} hint={`순환 ${m.cycles}개`} />
      <Stat
        label="시작 ~ 종료"
        value={m.startAt ? `${fmtTime(m.startAt, tz)}~${fmtTime(m.endAt, tz)}` : '-'}
        hint={m.startAt ? (days ? `${fmtDate(m.startAt, tz)} ~ ${fmtDate(m.endAt! - 1, tz)}` : fmtDate(m.startAt, tz)) : ''}
      />
      <Stat label="최대 적치 대기" value={m.staged ? `${m.maxWaitMinutes}분` : '-'} hint="짐을 적치 공간에 둔 시간" />
    </div>
  );
}

function PlanTabs(props: {
  d: PlanDetail;
  names: Names;
  pid: number;
  areas: StagingArea[];
  resources: SharedResource[];
  employees: Employee[];
  onSaved: (d: PlanDetail) => void;
}) {
  const { d } = props;
  const p = d.plan;
  const [view, setView] = useQueryParam('view');
  const [editing, setEditing] = useState<PlanItem | null>(null);
  const issueCount = p.metrics.blocked + p.cycles.length;
  const cur = view || (p.metrics.blocked ? 'issues' : 'timeline');
  const tabs: [string, string][] = [
    ['issues', `배정 불가·순환 ${issueCount ? `(${p.metrics.blocked}/${p.cycles.length})` : ''}`],
    ['timeline', '시간대별 이동표'],
    ['people', '직원별 일정'],
    ...(d.compareTo ? ([['changes', `변경 (${d.changes.length})`]] as [string, string][]) : []),
    ['usage', '자원 사용'],
  ];
  const canEdit = p.status === 'draft';
  return (
    <>
      <div className="chips" style={{ marginBottom: 12 }}>
        {tabs.map(([k, label]) => (
          <button key={k} type="button" className={`chip ${cur === k ? 'on' : ''}`} onClick={() => setView(k)}>
            {label}
          </button>
        ))}
      </div>
      {cur === 'issues' && <IssuesView d={d} names={props.names} canEdit={canEdit} onEdit={setEditing} />}
      {cur === 'timeline' && <TimelineView d={d} names={props.names} resources={props.resources} areas={props.areas} />}
      {cur === 'people' && <PeopleView d={d} names={props.names} employees={props.employees} canEdit={canEdit} onEdit={setEditing} onSaved={props.onSaved} />}
      {cur === 'changes' && (
        <div className="panel">
          <ChangesTable changes={d.changes} names={props.names} />
        </div>
      )}
      {cur === 'usage' && <UsageView d={d} resources={props.resources} areas={props.areas} />}
      {editing && <EditItemDialog plan={p} item={editing} slots={d.slots} areas={props.areas} names={props.names} onClose={() => setEditing(null)} onSaved={props.onSaved} />}
    </>
  );
}

function SeatPath({ it, names }: { it: Pick<PlanItem, 'from' | 'to' | 'stagingAreaId' | 'mode'>; names: Names }) {
  return (
    <span className="seat nowrap">
      {it.from ? seatLabel(it.from) : <span className="faint">신규</span>}
      <span className="arrow">→</span>
      {it.mode === 'staged' && (
        <>
          <span className="badge purple">{names.area(it.stagingAreaId)}</span>
          <span className="arrow">→</span>
        </>
      )}
      {it.to ? seatLabel(it.to) : <span className="faint">비우기만</span>}
    </span>
  );
}

function IssuesView({ d, names, canEdit, onEdit }: { d: PlanDetail; names: Names; canEdit: boolean; onEdit: (it: PlanItem) => void }) {
  const p = d.plan;
  const { project } = useProject();
  const zone = project.settings.timezone;
  const byId = useMemo(() => new Map(p.items.map((i) => [i.employeeId, i])), [p.items]);
  const blocked = p.items.filter((i) => i.mode === 'blocked').sort((a, b) => (a.rootId ?? a.employeeId) - (b.rootId ?? b.employeeId) || a.employeeId - b.employeeId);
  return (
    <div className="grid two">
      <section className="panel">
        <div className="panel-head">
          <h2>배정하지 못한 이동</h2>
          <span className={`badge ${blocked.length ? 'danger' : 'ok'}`}>{blocked.length}명</span>
        </div>
        {blocked.length === 0 ? (
          <Empty>모든 직원의 일정을 정했습니다.</Empty>
        ) : (
          <div className="panel-body col" style={{ maxHeight: 640, overflow: 'auto' }}>
            {blocked.map((it) => (
              <div key={it.employeeId} className="cycle">
                <div className="row between">
                  <span className="strong">{names.emp(it.employeeId)}</span>
                  {it.reasonCode && <span className="badge danger">{BLOCK_LABEL[it.reasonCode]}</span>}
                </div>
                <div className="small" style={{ margin: '4px 0' }}>
                  <SeatPath it={it} names={names} />
                </div>
                <div className="small">{it.reason}</div>
                <div className="row small muted" style={{ marginTop: 6 }}>
                  {it.blockerId && <span>새 좌석 현재 사용자: {names.emp(it.blockerId)}</span>}
                  {it.rootId && it.rootId !== it.employeeId && <span>근본 원인: {names.emp(it.rootId)}</span>}
                  <div className="grow" />
                  {canEdit && (
                    <button className="btn sm" onClick={() => onEdit(it)}>
                      일정 직접 정하기
                    </button>
                  )}
                </div>
              </div>
            ))}
          </div>
        )}
      </section>
      <section className="panel">
        <div className="panel-head">
          <h2>서로의 자리를 기다리는 순환</h2>
          <span className="badge">{p.cycles.length}개</span>
        </div>
        {p.cycles.length === 0 ? (
          <Empty>순환이 없어 임시 적치 없이 이동할 수 있습니다.</Empty>
        ) : (
          <div className="panel-body" style={{ maxHeight: 640, overflow: 'auto' }}>
            {p.cycles.map((c, ci) => {
              const steps: PlanOp[] = planOps(c.memberIds.map((id) => byId.get(id)!).filter(Boolean));
              return (
                <div key={ci} className="cycle">
                  <div className="row between">
                    <span className="strong">순환 {c.memberIds.length}명</span>
                    {c.blocked ? <span className="badge danger">배정 불가</span> : <span className="badge purple">임시 적치: {names.emp(c.stagedId)}</span>}
                  </div>
                  <div className="seq-steps">
                    {c.memberIds.map((id, i) => (
                      <span key={id} className={`seq-step ${id === c.stagedId ? 'stage' : ''}`}>
                        {names.emp(id)} → {names.emp(c.memberIds[(i + 1) % c.memberIds.length])} 자리
                      </span>
                    ))}
                  </div>
                  {c.blocked ? (
                    <div className="small danger-text" style={{ marginTop: 6 }}>
                      {c.reason}
                    </div>
                  ) : (
                    <>
                      <div className="small muted" style={{ marginTop: 8 }}>
                        적치 장소: <b>{names.area(c.stagingAreaId)}</b> · 이동 순서
                      </div>
                      <div className="seq-steps">
                        {steps.map((op, i) => (
                          <span key={i} className={`seq-step ${op.type === 'toStaging' || op.type === 'fromStaging' ? 'stage' : ''}`}>
                            {i + 1}. {fmtTime(op.start, zone)} {names.emp(op.employeeId)} {OP_LABEL[op.type]}
                          </span>
                        ))}
                      </div>
                    </>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </section>
    </div>
  );
}

function opFromTo(op: PlanOp, names: Names): [string, string] {
  const from = op.type === 'arrive' ? '신규' : op.type === 'fromStaging' ? names.area(op.stagingAreaId) : seatLabel(op.from);
  const to = op.type === 'leave' ? '(비우기만)' : op.type === 'toStaging' ? names.area(op.stagingAreaId) : seatLabel(op.to);
  return [from, to];
}

function TimelineView({ d, names, resources, areas }: { d: PlanDetail; names: Names; resources: SharedResource[]; areas: StagingArea[] }) {
  const { project } = useProject();
  const tz = project.settings.timezone;
  const [q, setQ] = useState('');
  const ops = useMemo(() => planOps(d.plan.items), [d.plan.items]);
  const usage = useMemo(() => new Map(d.usage.map((u) => [u.slot.start, u])), [d.usage]);
  const groups = useMemo(() => {
    const ql = q.trim().toLowerCase();
    const m = new Map<number, PlanOp[]>();
    for (const op of ops) {
      if (ql) {
        const [f, t] = opFromTo(op, names);
        if (![names.emp(op.employeeId), f, t].join(' ').toLowerCase().includes(ql)) continue;
      }
      const g = m.get(op.start) ?? [];
      g.push(op);
      m.set(op.start, g);
    }
    return [...m.entries()];
  }, [ops, q, names]);
  const multiDay = new Set(d.slots.map((s) => fmtDate(s.start, tz))).size > 1;
  return (
    <div className="panel">
      <div className="panel-head">
        <input className="input" placeholder="이름·좌석 검색" value={q} onChange={(e) => setQ(e.target.value)} style={{ width: 220 }} />
        <div className="grow" />
        <span className="small muted">
          작업 {ops.length.toLocaleString()}건 · 한 시간대에 같이 적힌 작업은 동시에 진행합니다
        </span>
      </div>
      {groups.length === 0 ? (
        <Empty>표시할 작업이 없습니다.</Empty>
      ) : (
        <div className="table-wrap" style={{ maxHeight: 'calc(100vh - 330px)' }}>
          <table className="tbl dense">
            <thead>
              <tr>
                <th className="num">순서</th>
                <th>직원</th>
                <th>작업</th>
                <th>출발</th>
                <th>도착</th>
                <th>먼저 비워야 할 사람</th>
              </tr>
            </thead>
            <tbody>
              {groups.map(([start, list]) => {
                const u = usage.get(start);
                return [
                  <tr key={`h${start}`} className="slot-row">
                    <td colSpan={6}>
                      <span className="row">
                        <span>{fmtRange(start, list[0].end, tz, multiDay)}</span>
                        <span className="muted">{list.length}건</span>
                        {u?.resources.map((r, i) =>
                          r.used ? (
                            <span key={`r${i}`} className="small muted">
                              {resources[i]?.name} {r.used}/{r.cap}
                            </span>
                          ) : null,
                        )}
                        {u?.staging.map((s, i) =>
                          s.used ? (
                            <span key={`s${i}`} className="small muted">
                              {areas[i]?.name} {s.used}/{s.cap}
                            </span>
                          ) : null,
                        )}
                      </span>
                    </td>
                  </tr>,
                  ...list.map((op) => {
                    const [f, t] = opFromTo(op, names);
                    return (
                      <tr key={`${op.employeeId}-${op.type}`}>
                        <td className="num muted">{op.seq}</td>
                        <td className="strong">{names.emp(op.employeeId)}</td>
                        <td>
                          <span className={`badge ${op.type === 'toStaging' || op.type === 'fromStaging' ? 'purple' : op.type === 'leave' ? 'warn' : op.type === 'arrive' ? 'info' : ''}`}>
                            {OP_LABEL[op.type]}
                          </span>
                        </td>
                        <td className="seat">{f}</td>
                        <td className="seat">{t}</td>
                        <td>{op.waitsForId ? names.emp(op.waitsForId) : <span className="faint">-</span>}</td>
                      </tr>
                    );
                  }),
                ];
              })}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

function PeopleView(props: { d: PlanDetail; names: Names; employees: Employee[]; canEdit: boolean; onEdit: (it: PlanItem) => void; onSaved: (d: PlanDetail) => void }) {
  const { d, names } = props;
  const { project } = useProject();
  const tz = project.settings.timezone;
  const [q, setQ] = useState('');
  const [mode, setMode] = useState('');
  const [page, setPage] = useState(0);
  const { run } = useAction();
  const emps = useMemo(() => new Map(props.employees.map((e) => [e.id, e])), [props.employees]);
  const rows = useMemo(() => {
    const ql = q.trim().toLowerCase();
    return d.plan.items
      .filter((it) => {
        if (mode === 'pinned' ? !it.pinned : mode && it.mode !== mode) return false;
        if (!ql) return true;
        const e = emps.get(it.employeeId);
        return [e?.name, e?.empNo, e?.dept, seatLabel(it.from), seatLabel(it.to)].join(' ').toLowerCase().includes(ql);
      })
      .sort((a, b) => (a.seq || 1e9) - (b.seq || 1e9) || a.employeeId - b.employeeId);
  }, [d.plan.items, q, mode, emps]);
  useEffect(() => setPage(0), [q, mode]);
  const PER = 100;
  const pages = Math.max(1, Math.ceil(rows.length / PER));
  const togglePin = (it: PlanItem) => run(() => patch<PlanDetail>(`/api/plans/${d.plan.id}/items/${it.employeeId}`, { pinned: !it.pinned }).then(props.onSaved));
  return (
    <div className="panel">
      <div className="panel-head">
        <input className="input" placeholder="이름·사번·부서·좌석 검색" value={q} onChange={(e) => setQ(e.target.value)} style={{ width: 240 }} />
        <select className="input" value={mode} onChange={(e) => setMode(e.target.value)}>
          <option value="">모든 방식</option>
          <option value="direct">직접 이동</option>
          <option value="staged">임시 적치 경유</option>
          <option value="blocked">배정 불가</option>
          <option value="pinned">고정한 일정</option>
        </select>
        <div className="grow" />
        {props.canEdit && <span className="small muted">고정한 일정은 ‘다시 계산’해도 바뀌지 않습니다.</span>}
      </div>
      <div className="table-wrap" style={{ maxHeight: 'calc(100vh - 330px)' }}>
        <table className="tbl dense">
          <thead>
            <tr>
              <th className="num">순서</th>
              <th>직원</th>
              <th>구분</th>
              <th>방식</th>
              <th>좌석</th>
              <th>자리 비움</th>
              <th>새 자리 입주</th>
              <th>먼저 비울 사람</th>
              <th>고정</th>
              {props.canEdit && <th />}
            </tr>
          </thead>
          <tbody>
            {rows.slice(page * PER, page * PER + PER).map((it) => {
              const e = emps.get(it.employeeId);
              return (
                <tr key={it.employeeId} className={it.mode === 'blocked' ? 'err' : ''}>
                  <td className="num muted">{it.seq || '-'}</td>
                  <td>
                    <span className="strong">{e?.name ?? names.emp(it.employeeId)}</span> <span className="small muted">{e?.empNo}</span>
                    {e?.dept && <div className="small muted">{e.dept}</div>}
                  </td>
                  <td>{KIND_LABEL[it.kind]}</td>
                  <td>
                    <span className={`badge ${it.mode === 'blocked' ? 'danger' : it.mode === 'staged' ? 'purple' : ''}`} title={it.reason ?? ''}>
                      {MODE_LABEL[it.mode]}
                    </span>
                  </td>
                  <td>
                    <SeatPath it={it} names={names} />
                  </td>
                  <td className="nowrap">{it.vacateStart !== null ? fmtRange(it.vacateStart, it.vacateEnd, tz) : <span className="faint">-</span>}</td>
                  <td className="nowrap">{it.moveInStart !== null ? fmtRange(it.moveInStart, it.moveInEnd, tz) : <span className="faint">-</span>}</td>
                  <td>{it.blockerId ? names.emp(it.blockerId) : <span className="faint">-</span>}</td>
                  <td>
                    <input type="checkbox" checked={it.pinned} disabled={!props.canEdit || it.mode === 'blocked'} onChange={() => togglePin(it)} aria-label="일정 고정" />
                  </td>
                  {props.canEdit && (
                    <td>
                      <button className="btn ghost sm" onClick={() => props.onEdit(it)}>
                        고치기
                      </button>
                    </td>
                  )}
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      {pages > 1 && (
        <div className="pager">
          <button className="btn sm" disabled={page === 0} onClick={() => setPage(page - 1)}>
            이전
          </button>
          <span className="small">
            {page + 1} / {pages}
          </span>
          <button className="btn sm" disabled={page >= pages - 1} onClick={() => setPage(page + 1)}>
            다음
          </button>
          <span className="small muted">{rows.length.toLocaleString()}명</span>
        </div>
      )}
    </div>
  );
}

const CHANGE_LABEL: Record<ItemChange['fields'][number], string> = {
  mode: '방식',
  vacate: '비움 시간',
  moveIn: '입주 시간',
  staging: '적치 장소',
  added: '추가',
  removed: '빠짐',
};

export function ChangesTable({ changes, names, highlight }: { changes: ItemChange[]; names: Names; highlight?: Set<number> }) {
  const { project } = useProject();
  const tz = project.settings.timezone;
  if (!changes.length) return <Empty>바뀐 일정이 없습니다.</Empty>;
  const sorted = [...changes].sort((a, b) => Number(highlight?.has(b.employeeId) ?? 0) - Number(highlight?.has(a.employeeId) ?? 0));
  return (
    <div className="table-wrap" style={{ maxHeight: 'calc(100vh - 330px)' }}>
      <table className="tbl dense">
        <thead>
          <tr>
            <th>직원</th>
            <th>바뀐 항목</th>
            <th>이전</th>
            <th>이후</th>
          </tr>
        </thead>
        <tbody>
          {sorted.map((c) => (
            <tr key={c.employeeId} className={highlight?.has(c.employeeId) ? 'hl' : ''}>
              <td className="strong">{names.emp(c.employeeId)}</td>
              <td>
                {c.fields.map((f) => (
                  <span key={f} className="badge" style={{ marginRight: 4 }}>
                    {CHANGE_LABEL[f]}
                  </span>
                ))}
              </td>
              <td className="muted">
                {itemWhen(c.before, tz)}
                {c.before?.mode === 'staged' && <div className="small">{names.area(c.before.stagingAreaId)}</div>}
              </td>
              <td className="strong">
                {itemWhen(c.after, tz)}
                {c.after?.mode === 'staged' && <div className="small">{names.area(c.after.stagingAreaId)}</div>}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function UsageView({ d, resources, areas }: { d: PlanDetail; resources: SharedResource[]; areas: StagingArea[] }) {
  const { project } = useProject();
  const tz = project.settings.timezone;
  const multiDay = new Set(d.slots.map((s) => fmtDate(s.start, tz))).size > 1;
  const rows = d.usage.filter((u) => u.ops > 0 || u.staging.some((s) => s.used > 0));
  if (!resources.length && !areas.length) return <Empty>공유 자원이나 임시 적치 공간이 없습니다.</Empty>;
  return (
    <div className="panel">
      <div className="table-wrap" style={{ maxHeight: 'calc(100vh - 300px)' }}>
        <table className="tbl dense">
          <thead>
            <tr>
              <th>시간대</th>
              <th className="num">작업</th>
              {resources.map((r) => (
                <th key={`r${r.id}`}>{r.name}</th>
              ))}
              {areas.map((a) => (
                <th key={`a${a.id}`}>적치: {a.name}</th>
              ))}
            </tr>
          </thead>
          <tbody>
            {rows.map((u) => (
              <tr key={u.slot.start}>
                <td className="nowrap">{fmtRange(u.slot.start, u.slot.end, tz, multiDay)}</td>
                <td className="num">{u.ops}</td>
                {u.resources.map((r, i) => (
                  <td key={`r${i}`}>
                    <div className="row" style={{ gap: 6 }}>
                      <span className={`num ${r.used > r.cap ? 'danger-text' : ''}`} style={{ width: 44 }}>
                        {r.used}/{r.cap}
                      </span>
                      <Meter used={r.used} cap={r.cap} />
                    </div>
                  </td>
                ))}
                {u.staging.map((s, i) => (
                  <td key={`s${i}`}>
                    <div className="row" style={{ gap: 6 }}>
                      <span className={`num ${s.used > s.cap ? 'danger-text' : ''}`} style={{ width: 44 }}>
                        {s.used}/{s.cap}
                      </span>
                      <Meter used={s.used} cap={s.cap} />
                    </div>
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

function EditItemDialog(props: { plan: Plan; item: PlanItem; slots: Interval[]; areas: StagingArea[]; names: Names; onClose: () => void; onSaved: (d: PlanDetail) => void }) {
  const { item: it, slots } = props;
  const { project } = useProject();
  const tz = project.settings.timezone;
  const multiDay = new Set(slots.map((s) => fmtDate(s.start, tz))).size > 1;
  const [mode, setMode] = useState<'direct' | 'staged'>(it.mode === 'staged' ? 'staged' : 'direct');
  const first = slots[0]?.start ?? 0;
  const [vs, setVs] = useState<number>(it.vacateStart ?? it.moveInStart ?? first);
  const [ms, setMs] = useState<number>(it.moveInStart ?? it.vacateStart ?? first);
  const [area, setArea] = useState<number | ''>(it.stagingAreaId ?? props.areas[0]?.id ?? '');
  const [result, setResult] = useState<Violation[] | null>(null);
  const { busy, run } = useAction();
  const slotSelect = (v: number, set: (n: number) => void) => (
    <select className="input" value={v} onChange={(e) => set(Number(e.target.value))}>
      {slots.map((s) => (
        <option key={s.start} value={s.start}>
          {fmtRange(s.start, s.end, tz, multiDay)}
        </option>
      ))}
    </select>
  );
  const save = () =>
    run(async () => {
      const body =
        mode === 'direct'
          ? { mode, vacateStart: vs, moveInStart: vs }
          : { mode, vacateStart: vs, moveInStart: ms, stagingAreaId: area === '' ? null : area };
      const r = await patch<PlanDetail>(`/api/plans/${props.plan.id}/items/${it.employeeId}`, body);
      props.onSaved(r);
      const mine = r.violations.filter((v) => v.employeeId === it.employeeId || v.employeeId === null);
      if (mine.length) setResult(mine);
      else props.onClose();
    }, '저장하고 고정했습니다.');
  return (
    <Modal
      title={`${props.names.emp(it.employeeId)} 일정 고치기`}
      onClose={props.onClose}
      foot={
        <>
          {it.pinned && (
            <button className="btn ghost" disabled={busy} onClick={() => run(() => patch<PlanDetail>(`/api/plans/${props.plan.id}/items/${it.employeeId}`, { pinned: false }).then((r) => (props.onSaved(r), props.onClose())), '고정을 풀었습니다.')}>
              고정 풀기
            </button>
          )}
          <div className="grow" />
          <button className="btn" onClick={props.onClose}>
            닫기
          </button>
          <button className="btn primary" disabled={busy || (mode === 'staged' && (area === '' || vs >= ms))} onClick={save}>
            저장(고정)
          </button>
        </>
      }
    >
      <div className="col">
        <div className="small">
          <SeatPath it={{ ...it, mode }} names={props.names} />
        </div>
        {it.mode === 'blocked' && it.reason && <div className="notice danger small">{it.reason}</div>}
        {it.kind === 'move' && (
          <div className="row">
            <button className={`btn grow ${mode === 'direct' ? 'on' : ''}`} onClick={() => setMode('direct')}>
              직접 이동
            </button>
            <button className={`btn grow ${mode === 'staged' ? 'on' : ''}`} onClick={() => setMode('staged')} disabled={!props.areas.length}>
              임시 적치 경유
            </button>
          </div>
        )}
        {mode === 'direct' ? (
          <label className="field">
            <span>{it.kind === 'new' ? '새 자리 입주 시간대' : it.kind === 'leave' ? '자리 비움 시간대' : '이동 시간대 (비우고 바로 새 자리로)'}</span>
            {slotSelect(vs, setVs)}
          </label>
        ) : (
          <>
            <label className="field">
              <span>기존 자리 → 적치 공간 반입</span>
              {slotSelect(vs, setVs)}
            </label>
            <label className="field">
              <span>적치 공간</span>
              <select className="input" value={area} onChange={(e) => setArea(e.target.value ? Number(e.target.value) : '')}>
                {props.areas.map((a) => (
                  <option key={a.id} value={a.id}>
                    {locLabel(a)} (수용 {a.capacity})
                  </option>
                ))}
              </select>
            </label>
            <label className="field">
              <span>적치 공간 → 새 자리</span>
              {slotSelect(ms, setMs)}
            </label>
            {vs >= ms && <div className="small danger-text">적치 반입이 새 자리 반입보다 앞서야 합니다.</div>}
          </>
        )}
        <div className="small muted">
          저장하면 이 일정을 고정합니다. 다른 직원 일정은 ‘다시 계산’을 누르면 고정한 일정에 맞춰 다시 짜입니다.
        </div>
        {result && (
          <div className="notice warn">
            <div className="strong">저장했지만 제약을 어깁니다. 시간을 바꾸거나 ‘다시 계산’하세요.</div>
            <ul style={{ margin: '6px 0 0', paddingLeft: 18 }}>
              {result.map((v, i) => (
                <li key={i}>{v.message}</li>
              ))}
            </ul>
          </div>
        )}
      </div>
    </Modal>
  );
}

function GenIssuesDialog({ issues, pid, onClose }: { issues: Issue[]; pid: number; onClose: () => void }) {
  return (
    <Modal
      title="배치표를 먼저 고쳐야 합니다"
      onClose={onClose}
      foot={
        <>
          <button className="btn" onClick={onClose}>
            닫기
          </button>
          <Link to={`/p/${pid}/roster?filter=errors`} className="btn primary">
            배치표에서 고치기
          </Link>
        </>
      }
    >
      <ul className="issue-list">
        {issues.map((i, k) => (
          <li key={k}>
            <span>{i.message}</span>
            <span className="rows">{i.rowNos.filter((r) => r !== null).length ? `행 ${i.rowNos.filter((r) => r !== null).join(', ')}` : ''}</span>
          </li>
        ))}
      </ul>
    </Modal>
  );
}
