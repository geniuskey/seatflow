import { useMemo, useState } from 'react';
import { ApiError, download, post } from '../api.ts';
import { confirmDialog, Empty, ErrorBox, Link, Meter, Modal, navigate, Stat, StatusBadge, useAction, useApi, useInterval, useQueryParam, useServerNow, useToast } from '../lib.tsx';
import { liveDetail, RecordDialog, STATUS_ORDER, stepLabel, useRecord } from '../progress.tsx';
import { ChangesTable, useNames, type PlanDetail } from './Plan.tsx';
import { useProject, useProjectEvents } from './ProjectShell.tsx';
import { STATUS_LABEL } from '../../../shared/timeline.ts';
import { seatLabel } from '../../../shared/seats.ts';
import { epochToLocal, fmtDateTime, fmtTime } from '../../../shared/time.ts';
import type { DelayInfo, LiveEmployee, LiveSnapshot, LiveStatus, PlanItem, ProjectSettings, StagingArea } from '../../../shared/types.ts';

export interface LiveData {
  snapshot: LiveSnapshot;
  plan: { id: number; version: number; confirmedAt: number | null; label: string; items: PlanItem[]; slotMinutes: number; stale: boolean } | null;
  draft: { id: number; version: number; kind: 'initial' | 'delay'; label: string } | null;
  employees: { id: number; empNo: string; name: string; dept: string }[];
  areas: StagingArea[];
  settings: ProjectSettings;
}

const STAT_TONE: Partial<Record<LiveStatus, string>> = { done: 'ok', ready: 'primary', waiting: 'warn', delayed: 'danger' };

export function LivePage() {
  const { project } = useProject();
  const pid = project.id;
  const tz = project.settings.timezone;
  const live = useApi<LiveData>(`/api/projects/${pid}/live`);
  useProjectEvents(() => live.reload());
  useInterval(() => live.reload(), 30_000);
  const data = live.data;
  const now = useServerNow(data?.snapshot.now);
  const names = useNames(data?.employees, data?.areas);
  const [status, setStatus] = useQueryParam('status');
  const [replan, setReplan] = useState<PlanDetail | null>(null);
  const onSnapshot = (s: LiveSnapshot | undefined) => s && live.setData((d) => (d ? { ...d, snapshot: s } : d));

  if (live.error) return <main className="page"><ErrorBox error={live.error} /></main>;
  if (!data) return <main className="page" />;
  const snap = data.snapshot;
  const c = snap.counts;
  const total = snap.employees.length;

  return (
    <main className="page">
      <div className="page-head">
        <div className="grow">
          <h1>당일 현황</h1>
          <div className="sub">
            {data.plan ? (
              <>
                확정 계획 v{data.plan.version} · {data.plan.label} · {fmtDateTime(data.plan.confirmedAt, tz)} 확정
              </>
            ) : (
              '확정된 계획이 없습니다.'
            )}
          </div>
        </div>
        <Clock now={now} tz={tz} snap={snap} />
        {data.plan && (
          <button className="btn" onClick={() => download(`/api/plans/${data.plan!.id}/export.xlsx`)}>
            현재 현황 엑셀
          </button>
        )}
        <Link to={`/p/${pid}/layout?mode=live`} className="btn">
          도면으로 보기
        </Link>
        <Link to={`/staff/${pid}`} className="btn">
          현장 화면
        </Link>
      </div>

      {project.settings.rehearsal && <RehearsalClock pid={pid} now={now} tz={tz} onDone={live.reload} />}

      {!data.plan ? (
        <div className="panel">
          <Empty>
            이동 계획을 확정하면 여기서 진행 상황을 봅니다. <Link to={`/p/${pid}/plan`}>이동 계획으로</Link>
          </Empty>
        </div>
      ) : (
        <>
          {data.draft && (
            <div className="notice info" style={{ marginBottom: 12 }}>
              검토 중인 {data.draft.kind === 'delay' ? '재조정안' : '초안'} v{data.draft.version}이 있습니다 ({data.draft.label}). <Link to={`/p/${pid}/plan/${data.draft.id}`}>열기</Link>
            </div>
          )}
          {data.plan.stale && (
            <div className="notice warn" style={{ marginBottom: 12 }}>
              확정 뒤 배치표나 조건이 바뀌었습니다. 바뀐 내용은 재조정안을 만들어 확정해야 반영됩니다.
            </div>
          )}
          <div className="stats" style={{ marginBottom: 16 }}>
            <Stat label="진행률" value={`${total ? Math.round((c.done / total) * 100) : 0}%`} hint={`${c.done} / ${total}명 완료`} tone="ok" />
            {(['ready', 'waiting', 'delayed', 'in_progress', 'staged', 'scheduled', 'unplanned', 'done'] as LiveStatus[]).map((k) =>
              k === 'unplanned' && !c[k] ? null : (
                <Stat key={k} label={STATUS_LABEL[k]} value={c[k].toLocaleString()} tone={c[k] ? STAT_TONE[k] : undefined} on={status === k} onClick={() => setStatus(status === k ? '' : k)} />
              ),
            )}
          </div>
          <div className="grid two" style={{ marginBottom: 16 }}>
            <DelaysPanel pid={pid} data={data} names={names} onReplan={setReplan} />
            <UsagePanel snap={snap} />
          </div>
          <LiveTable pid={pid} data={data} names={names} now={now} status={status as LiveStatus | ''} onSnapshot={onSnapshot} reload={live.reload} />
        </>
      )}
      {replan && <ReplanDialog d={replan} names={names} pid={pid} onClose={() => setReplan(null)} onDone={live.reload} />}
    </main>
  );
}

function Clock({ now, tz, snap }: { now: number; tz: string; snap: LiveSnapshot }) {
  const local = epochToLocal(now, tz);
  const sec = String(Math.floor((now / 1000) % 60)).padStart(2, '0');
  return (
    <div className="stat" style={{ minWidth: 170, padding: '6px 12px' }}>
      <div className="label">현재 시각</div>
      <div className="value" style={{ fontSize: 20 }}>
        {local.slice(11)}
        <span className="muted" style={{ fontSize: 14 }}>
          :{sec}
        </span>
      </div>
      <div className="hint">{snap.inWindow ? (snap.currentSlot ? `시간대 ${fmtTime(snap.currentSlot.start, tz)}~${fmtTime(snap.currentSlot.end, tz)}` : '이사 시간') : '이사 가능 시간 밖'}</div>
    </div>
  );
}

function RehearsalClock({ pid, now, tz, onDone }: { pid: number; now: number; tz: string; onDone: () => void }) {
  const { project } = useProject();
  const { busy, run } = useAction();
  const [at, setAt] = useState(() => project.settings.windows[0]?.start ?? epochToLocal(now, tz));
  const clock = (body: unknown) => run(() => post(`/api/projects/${pid}/clock`, body).then(onDone));
  return (
    <div className="notice info row" style={{ marginBottom: 12, flexWrap: 'wrap' }}>
      <span className="strong">리허설 시각</span>
      <input className="input sm" type="datetime-local" value={at} onChange={(e) => setAt(e.target.value)} />
      <button className="btn sm" disabled={busy || !at} onClick={() => clock({ set: at })}>
        이 시각으로
      </button>
      <span className="muted">|</span>
      {[5, 15, 60].map((m) => (
        <button key={m} className="btn sm" disabled={busy} onClick={() => clock({ advanceMinutes: m })}>
          +{m}분
        </button>
      ))}
      <button className="btn sm ghost" disabled={busy} onClick={() => clock({ set: null })}>
        실제 시각
      </button>
      <div className="grow" />
      <button
        className="btn sm danger"
        disabled={busy}
        onClick={() => confirmDialog('리허설 진행 기록을 모두 지울까요?') && run(() => post(`/api/projects/${pid}/reset-progress`).then(onDone), '진행 기록을 지웠습니다.')}
      >
        진행 기록 지우기
      </button>
    </div>
  );
}

function DelaysPanel({ pid, data, names, onReplan }: { pid: number; data: LiveData; names: ReturnType<typeof useNames>; onReplan: (d: PlanDetail) => void }) {
  const tz = data.settings.timezone;
  const delays = data.snapshot.delays;
  const items = useMemo(() => new Map(data.plan!.items.map((i) => [i.employeeId, i])), [data.plan]);
  const [sel, setSel] = useState<Record<number, number | false>>({});
  const { busy, run } = useAction();
  const minutesOf = (dl: DelayInfo) => {
    const v = sel[dl.employeeId];
    return v === undefined ? data.settings.slotMinutes : v;
  };
  const chosen = delays.filter((dl) => minutesOf(dl) !== false);
  const go = () =>
    run(async () => {
      const r = await post<PlanDetail>(`/api/projects/${pid}/replan-delay`, { delays: chosen.map((dl) => ({ employeeId: dl.employeeId, minutes: minutesOf(dl) })) });
      onReplan(r);
    });
  return (
    <section className="panel">
      <div className="panel-head">
        <h2>지연</h2>
        <span className={`badge ${delays.length ? 'danger' : 'ok'}`}>{delays.length}건</span>
        <div className="grow" />
        {delays.length > 0 && (
          <button className="btn primary sm" disabled={busy || !chosen.length} onClick={go}>
            영향받는 직원만 재조정
          </button>
        )}
      </div>
      {delays.length === 0 ? (
        <Empty>지연된 이동이 없습니다.</Empty>
      ) : (
        <div className="panel-body col" style={{ maxHeight: 420, overflow: 'auto' }}>
          {delays.map((dl) => {
            const it = items.get(dl.employeeId);
            const m = minutesOf(dl);
            return (
              <div key={dl.employeeId} className="cycle">
                <div className="row">
                  <input
                    type="checkbox"
                    checked={m !== false}
                    onChange={(e) => setSel({ ...sel, [dl.employeeId]: e.target.checked ? data.settings.slotMinutes : false })}
                    aria-label="재조정에 포함"
                  />
                  <span className="strong">{names.emp(dl.employeeId)}</span>
                  <span className="badge danger">{dl.overdueMinutes}분 지연</span>
                  <span className="small muted">
                    {stepLabel(dl.step, it)} · 예정 {fmtTime(dl.scheduledEnd, tz)}까지
                  </span>
                </div>
                <div className="small" style={{ marginTop: 4 }}>
                  막힌 좌석: <span className="seat strong">{seatLabel(dl.causeSeat)}</span>
                </div>
                <div className="small" style={{ marginTop: 2 }}>
                  영향받는 직원 {dl.affectedIds.length}명
                  {dl.affectedIds.length > 0 && (
                    <span className="muted">
                      : {dl.affectedIds.slice(0, 8).map((id) => names.emp(id)).join(', ')}
                      {dl.affectedIds.length > 8 ? ` 외 ${dl.affectedIds.length - 8}명` : ''}
                    </span>
                  )}
                </div>
                {m !== false && (
                  <div className="row small" style={{ marginTop: 6 }}>
                    지금부터
                    <input
                      className="input sm"
                      type="number"
                      min={0}
                      max={600}
                      step={5}
                      style={{ width: 70 }}
                      value={m}
                      onChange={(e) => setSel({ ...sel, [dl.employeeId]: Math.max(0, Number(e.target.value) || 0) })}
                    />
                    분 뒤에 끝난다고 보고 다시 짭니다
                  </div>
                )}
              </div>
            );
          })}
          <div className="small muted">완료·이동 중이거나 이 지연과 무관한 직원의 일정은 그대로 둡니다. 재조정안을 확인한 뒤 확정하면 직원 화면에 반영됩니다.</div>
        </div>
      )}
    </section>
  );
}

function UsagePanel({ snap }: { snap: LiveSnapshot }) {
  const rows = [...snap.resourceUse.map((r) => ({ ...r, kind: '자원' })), ...snap.stagingUse.map((s) => ({ ...s, kind: '적치' }))];
  return (
    <section className="panel">
      <div className="panel-head">
        <h2>지금 사용 중</h2>
      </div>
      {rows.length === 0 ? (
        <Empty>공유 자원·적치 공간이 없습니다.</Empty>
      ) : (
        <div className="panel-body col">
          {rows.map((r) => (
            <div key={`${r.kind}${r.id}`} className="row">
              <span className="badge">{r.kind}</span>
              <span style={{ width: 160 }}>{r.name}</span>
              <div className="grow">
                <Meter used={r.inUse} cap={r.capacity} />
              </div>
              <span className="num" style={{ width: 56, textAlign: 'right' }}>
                {r.inUse} / {r.capacity}
              </span>
            </div>
          ))}
          <div className="small muted">엘리베이터 등은 방금 출발한 이동(한 시간대 동안)을, 적치 공간은 짐을 들여놓고 아직 가져가지 않은 직원 수를 셉니다.</div>
        </div>
      )}
    </section>
  );
}

function LiveTable(props: {
  pid: number;
  data: LiveData;
  names: ReturnType<typeof useNames>;
  now: number;
  status: LiveStatus | '';
  onSnapshot: (s: LiveSnapshot | undefined) => void;
  reload: () => void;
}) {
  const { data, names, pid } = props;
  const tz = data.settings.timezone;
  const [q, setQ] = useState('');
  const [page, setPage] = useState(0);
  const [rec, setRec] = useState<number | null>(null);
  const { busy, record } = useRecord(pid);
  const items = useMemo(() => new Map(data.plan!.items.map((i) => [i.employeeId, i])), [data.plan]);
  const emps = useMemo(() => new Map(data.employees.map((e) => [e.id, e])), [data.employees]);
  const rows = useMemo(() => {
    const ql = q.trim().toLowerCase();
    return data.snapshot.employees
      .filter((le) => {
        if (props.status && le.status !== props.status) return false;
        if (!ql) return true;
        const e = emps.get(le.employeeId);
        const it = items.get(le.employeeId);
        return [e?.name, e?.empNo, e?.dept, seatLabel(it?.from), seatLabel(it?.to)].join(' ').toLowerCase().includes(ql);
      })
      .sort(
        (a, b) =>
          STATUS_ORDER.indexOf(a.status) - STATUS_ORDER.indexOf(b.status) ||
          (a.stepStart ?? Infinity) - (b.stepStart ?? Infinity) ||
          (items.get(a.employeeId)?.seq ?? 0) - (items.get(b.employeeId)?.seq ?? 0),
      );
  }, [data, q, props.status, emps, items]);
  const PER = 100;
  const pages = Math.max(1, Math.ceil(rows.length / PER));
  const pg = Math.min(page, pages - 1);
  const mark = (le: LiveEmployee, field: 'vacated' | 'movedIn') => record(le.employeeId, field, true).then((r) => props.onSnapshot(r?.snapshot));
  const recLe = rec !== null ? data.snapshot.employees.find((l) => l.employeeId === rec) : undefined;
  const recIt = rec !== null ? items.get(rec) : undefined;
  return (
    <section className="panel">
      <div className="panel-head">
        <h2>직원별 진행</h2>
        <input className="input" placeholder="이름·사번·부서·좌석 검색" value={q} onChange={(e) => (setQ(e.target.value), setPage(0))} style={{ width: 240 }} />
        {props.status && <span className="badge">{STATUS_LABEL[props.status]}만 보기</span>}
        <div className="grow" />
        <span className="small muted">{rows.length.toLocaleString()}명</span>
      </div>
      <div className="table-wrap" style={{ maxHeight: 'calc(100vh - 260px)' }}>
        <table className="tbl dense">
          <thead>
            <tr>
              <th>직원</th>
              <th>상태</th>
              <th>내용</th>
              <th>좌석</th>
              <th>자리 비움</th>
              <th>새 자리 도착</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {rows.slice(pg * PER, pg * PER + PER).map((le) => {
              const it = items.get(le.employeeId)!;
              const e = emps.get(le.employeeId);
              return (
                <tr key={le.employeeId} className={le.status === 'delayed' ? 'err' : le.status === 'ready' ? 'hl' : ''}>
                  <td>
                    <span className="strong">{e?.name}</span> <span className="small muted">{e?.empNo}</span>
                    {e?.dept && <div className="small muted">{e.dept}</div>}
                  </td>
                  <td>
                    <StatusBadge status={le.status} />
                  </td>
                  <td className="small" style={{ maxWidth: 360 }}>
                    {liveDetail(le, it, names.emp, tz)}
                  </td>
                  <td className="small seat">
                    {it.from ? seatLabel(it.from) : '신규'} → {it.mode === 'staged' ? `${names.area(it.stagingAreaId)} → ` : ''}
                    {it.to ? seatLabel(it.to) : '비우기만'}
                  </td>
                  <td className="nowrap">
                    {it.kind === 'new' ? (
                      <span className="faint">-</span>
                    ) : le.vacatedAt ? (
                      <span className="ok-text">{fmtTime(le.vacatedAt, tz)}</span>
                    ) : (
                      <button className="btn sm" disabled={busy || it.mode === 'blocked'} onClick={() => mark(le, 'vacated')}>
                        비움 기록
                      </button>
                    )}
                  </td>
                  <td className="nowrap">
                    {it.kind === 'leave' ? (
                      <span className="faint">-</span>
                    ) : le.movedInAt ? (
                      <span className="ok-text">{fmtTime(le.movedInAt, tz)}</span>
                    ) : (
                      <button className="btn sm" disabled={busy || it.mode === 'blocked'} onClick={() => mark(le, 'movedIn')}>
                        도착 기록
                      </button>
                    )}
                  </td>
                  <td>
                    <button className="btn ghost sm" onClick={() => setRec(le.employeeId)}>
                      정정
                    </button>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      {pages > 1 && (
        <div className="pager">
          <button className="btn sm" disabled={pg === 0} onClick={() => setPage(pg - 1)}>
            이전
          </button>
          <span className="small">
            {pg + 1} / {pages}
          </span>
          <button className="btn sm" disabled={pg >= pages - 1} onClick={() => setPage(pg + 1)}>
            다음
          </button>
        </div>
      )}
      {rec !== null && recIt && (
        <RecordDialog
          pid={pid}
          tz={tz}
          now={props.now}
          name={names.emp(rec)}
          item={recIt}
          le={recLe}
          area={data.areas.find((a) => a.id === recIt.stagingAreaId)}
          onClose={() => setRec(null)}
          onDone={props.reload}
        />
      )}
    </section>
  );
}

function ReplanDialog({ d, names, pid, onClose, onDone }: { d: PlanDetail; names: ReturnType<typeof useNames>; pid: number; onClose: () => void; onDone: () => void }) {
  const { busy, run } = useAction();
  const toast = useToast();
  const affected = useMemo(() => new Set(d.affectedIds ?? []), [d]);
  const m = d.plan.metrics;
  const { project } = useProject();
  const tz = project.settings.timezone;
  const confirm = () =>
    run(async () => {
      try {
        await post(`/api/plans/${d.plan.id}/confirm`, {});
      } catch (e) {
        if (!(e instanceof ApiError) || e.data.code !== 'HAS_BLOCKED') throw e;
        if (!confirmDialog(`${e.message} 이 직원들은 ‘일정 미정’으로 안내됩니다. 그래도 확정할까요?`)) return;
        await post(`/api/plans/${d.plan.id}/confirm`, { force: true });
      }
      toast('재조정안을 확정했습니다. 직원 화면에 반영됩니다.');
      onDone();
      onClose();
    });
  const discard = () =>
    run(async () => {
      await post(`/api/plans/${d.plan.id}/discard`);
      onDone();
      onClose();
    }, '재조정안을 버렸습니다.');
  return (
    <Modal
      wide
      title={`재조정안 v${d.plan.version}`}
      onClose={onClose}
      foot={
        <>
          <button className="btn danger" disabled={busy} onClick={discard}>
            버리기
          </button>
          <button className="btn" onClick={() => navigate(`/p/${pid}/plan/${d.plan.id}?view=changes`)}>
            계획 화면에서 자세히
          </button>
          <div className="grow" />
          <button className="btn" onClick={onClose}>
            나중에
          </button>
          <button className="btn primary" disabled={busy || d.violations.length > 0 || d.stale} onClick={confirm}>
            확정하고 알리기
          </button>
        </>
      }
    >
      <div className="col">
        <div className="small muted">{d.plan.label} · 기준 시각 {fmtDateTime(d.plan.generatedAt, tz)}</div>
        <div className="stats">
          <Stat label="다시 배정한 직원" value={affected.size.toLocaleString()} hint="지연 직원 포함" />
          <Stat label="일정 바뀜" value={d.changes.length.toLocaleString()} tone={d.changes.length ? 'warn' : undefined} />
          <Stat label="배정 불가" value={m.blocked.toLocaleString()} tone={m.blocked ? 'danger' : undefined} />
          <Stat label="새 종료 예정" value={m.endAt ? fmtTime(m.endAt, tz) : '-'} />
        </div>
        {d.stale && <div className="notice warn">배치표나 조건이 바뀌어 이 재조정안은 확정할 수 없습니다. 다시 만드세요.</div>}
        {d.violations.length > 0 && (
          <div className="notice danger">
            {d.violations.slice(0, 5).map((v, i) => (
              <div key={i}>{v.message}</div>
            ))}
          </div>
        )}
        {m.blocked > 0 && (
          <div className="notice warn">
            {d.plan.items
              .filter((i) => i.mode === 'blocked')
              .slice(0, 5)
              .map((i) => (
                <div key={i.employeeId}>
                  <b>{names.emp(i.employeeId)}</b>: {i.reason}
                </div>
              ))}
          </div>
        )}
        <ChangesTable changes={d.changes} names={names} highlight={affected} />
      </div>
    </Modal>
  );
}
