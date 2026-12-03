import { useEffect, useState } from 'react';
import { api, ApiError, get } from '../api.ts';
import { confirmDialog, Spinner, useEvents, useInterval, useServerNow, useToast } from '../lib.tsx';
import { SeatMiniMaps, type MiniFloor } from '../floor/MiniMap.tsx';
import { STATUS_LABEL } from '../../../shared/timeline.ts';
import { locLabel, seatLabel } from '../../../shared/seats.ts';
import { fmtDate, fmtRange, fmtTime } from '../../../shared/time.ts';
import type { EmployeeKind, LiveEmployee, LiveStatus, PlanItem, Seat, StagingArea } from '../../../shared/types.ts';

interface EmpData {
  project: { name: string; timezone: string; rehearsal: boolean; slotMinutes: number };
  now: number;
  employee: { name: string; empNo: string; dept: string };
  kind: EmployeeKind | null;
  curSeat: Seat | null;
  newSeat: Seat | null;
  floors: MiniFloor[];
  plan: { version: number; confirmedAt: number | null } | null;
  item: PlanItem | null;
  live: LiveEmployee | null;
  stagingArea: StagingArea | null;
  progress: { vacatedAt: number | null; movedInAt: number | null };
  seatText: { cur: string; next: string };
}

function hero(d: EmpData, tz: string): { cls: LiveStatus; title: string; msg: string } {
  const it = d.item;
  const le = d.live;
  const area = d.stagingArea ? d.stagingArea.name : '임시 적치 공간';
  const next = d.newSeat ? seatLabel(d.newSeat) : '새 자리';
  if (d.kind === 'stay') return { cls: 'done', title: '이번 이사에서는 자리를 옮기지 않습니다', msg: `지금 자리(${seatLabel(d.curSeat)})를 그대로 씁니다.` };
  if (!d.plan) return { cls: 'unplanned', title: '이사 일정을 준비하고 있습니다', msg: '일정이 확정되면 이 화면에 바로 표시됩니다.' };
  if (!it) return { cls: 'unplanned', title: '이번 이사 계획에 포함되지 않았습니다', msg: '자리 이동이 필요하다면 운영자에게 문의하세요.' };
  if (!le || le.status === 'unplanned') return { cls: 'unplanned', title: '일정을 조정하고 있습니다', msg: '운영자가 시간을 정하는 대로 이 화면에 안내합니다. 짐은 미리 싸 두세요.' };
  const when = fmtRange(le.stepStart, le.stepEnd, tz);
  switch (le.status) {
    case 'done':
      return { cls: 'done', title: '이사 완료', msg: it.kind === 'leave' ? '자리를 비웠습니다. 수고하셨습니다.' : `${next}로 옮기셨습니다. 수고하셨습니다.` };
    case 'in_progress':
      return { cls: 'in_progress', title: '이동 중', msg: `${next}에 짐을 다 옮기면 아래 ‘새 자리에 도착했어요’를 눌러 주세요.` };
    case 'staged':
      return { cls: 'staged', title: '짐을 임시 적치 공간에 두었습니다', msg: `${fmtRange(le.stepStart, le.stepEnd, tz)}에 ${area}에서 ${next}로 옮깁니다.` };
    case 'ready':
      if (le.step === 'move') return { cls: 'ready', title: '지금 이동하세요', msg: `기존 자리의 짐을 ${next}로 옮긴 뒤 아래 버튼으로 알려 주세요. (배정 ${when})` };
      if (le.step === 'vacate')
        return it.mode === 'staged'
          ? { cls: 'ready', title: '지금 짐을 임시 적치 공간으로 옮기세요', msg: `${area}로 옮긴 뒤 ‘기존 자리 비웠어요’를 눌러 주세요. 새 자리로는 나중에 옮깁니다.` }
          : { cls: 'ready', title: '지금 자리를 비워 주세요', msg: `자리를 다 비우면 아래 버튼을 눌러 주세요. (배정 ${when})` };
      return it.mode === 'staged'
        ? { cls: 'ready', title: '지금 새 자리로 옮기세요', msg: `${area}에 둔 짐을 ${next}로 옮긴 뒤 아래 버튼을 눌러 주세요.` }
        : { cls: 'ready', title: '지금 새 자리로 입주하세요', msg: `${next}로 짐을 옮긴 뒤 아래 버튼을 눌러 주세요. (배정 ${when})` };
    case 'waiting':
      if (le.waitReason === 'seat') return { cls: 'waiting', title: '잠시 기다려 주세요', msg: `새 자리(${next})를 쓰던 분이 아직 자리를 비우지 않았습니다. 비워지면 이 화면이 바로 바뀝니다.` };
      if (le.waitReason === 'capacity') return { cls: 'waiting', title: '잠시 기다려 주세요', msg: `${le.capacityName ?? '엘리베이터'}가 붐빕니다. 곧 이동할 수 있습니다.` };
      if (le.waitReason === 'staging') return { cls: 'waiting', title: '잠시 기다려 주세요', msg: `${area}에 자리가 나면 이동할 수 있습니다.` };
      return { cls: 'waiting', title: '다음 이사 시간에 진행합니다', msg: '지금은 이사 가능 시간이 아닙니다.' };
    case 'delayed':
      return {
        cls: 'delayed',
        title: '예정 시간이 지났습니다',
        msg:
          le.step === 'moveIn'
            ? `새 자리로 옮기셨다면 아래 버튼을 눌러 주세요. 운영자가 일정을 다시 안내할 수 있습니다.`
            : `자리를 비우셨다면 아래 버튼을 바로 눌러 주세요. 이 자리로 들어올 분이 기다리고 있을 수 있습니다.`,
      };
    case 'scheduled':
    default: {
      const what = le.step === 'move' ? '자리 이동' : le.step === 'vacate' ? (it.mode === 'staged' ? '임시 적치 공간으로 짐 옮기기' : '자리 비우기') : '새 자리 입주';
      return { cls: 'scheduled', title: `${fmtTime(le.stepStart, tz)} ${what}`, msg: `${fmtDate(le.stepStart!, tz)} ${when}에 시작합니다. 그 전에 짐을 싸 두세요.` };
    }
  }
}

export function EmployeeView({ token }: { token: string }) {
  const [d, setD] = useState<EmpData | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const toast = useToast();
  const load = () =>
    get<EmpData>(`/api/e/${token}`)
      .then((x) => (setD(x), setErr(null)))
      .catch((e: ApiError) => setErr(e.message));
  useEffect(() => {
    void load();
  }, [token]);
  useEvents(`/api/e/${token}/events`, () => void load());
  useInterval(() => void load(), 30_000);
  const now = useServerNow(d?.now);

  // 일정이 바뀌면 알림
  const seenKey = `seatflow:seen:${token}`;
  const sig = d?.item ? `${d.plan?.version}:${d.item.mode}:${d.item.vacateStart}:${d.item.moveInStart}:${d.item.stagingAreaId}` : d?.plan ? `${d.plan.version}:none` : '';
  const [changed, setChanged] = useState(false);
  useEffect(() => {
    if (!sig) return;
    const prev = localStorage.getItem(seenKey);
    const prevSched = prev?.split(':').slice(1).join(':');
    const curSched = sig.split(':').slice(1).join(':');
    if (prev && prevSched !== curSched) setChanged(true);
    else if (!prev || prev !== sig) localStorage.setItem(seenKey, sig);
  }, [sig]);
  const ackChange = () => {
    localStorage.setItem(seenKey, sig);
    setChanged(false);
  };

  useEffect(() => {
    if (d) document.title = `${d.employee.name} · 자리 이동 안내`;
  }, [d?.employee.name]);

  if (err)
    return (
      <div className="center-screen">
        <div className="notice danger">{err}</div>
      </div>
    );
  if (!d)
    return (
      <div className="center-screen">
        <Spinner />
      </div>
    );
  const tz = d.project.timezone;
  const it = d.item;
  const h = hero(d, tz);
  const vacated = d.progress.vacatedAt !== null;
  const movedIn = d.progress.movedInAt !== null;
  const active = d.plan && it && it.mode !== 'blocked';
  const actNow = d.live?.status === 'ready' || d.live?.status === 'delayed' || d.live?.status === 'in_progress' || d.live?.status === 'staged';
  const send = async (field: 'vacated' | 'movedIn', value: boolean) => {
    const label = field === 'vacated' ? '기존 자리를 비웠다' : '새 자리에 도착했다';
    if (value && field === 'movedIn' && d.live?.status === 'waiting' && d.live.waitReason === 'seat' && !confirmDialog('새 자리를 쓰던 분이 아직 비웠다고 알리지 않았습니다. 그래도 도착으로 기록할까요?')) return;
    if (!confirmDialog(value ? `‘${label}’고 알릴까요?` : `‘${label}’ 기록을 취소할까요?`)) return;
    setBusy(true);
    try {
      await api('POST', `/api/e/${token}/progress`, { field, value });
      toast(value ? '알렸습니다. 고맙습니다!' : '취소했습니다.');
      await load();
    } catch (e) {
      toast((e as Error).message, 'error');
    } finally {
      setBusy(false);
    }
  };

  const steps: { when: string; what: string; done: boolean; now: boolean }[] = [];
  if (it && it.mode !== 'blocked') {
    const area = d.stagingArea ? d.stagingArea.name : '임시 적치 공간';
    const cur = d.live?.step;
    if (it.mode === 'staged') {
      steps.push({ when: fmtRange(it.vacateStart, it.vacateEnd, tz), what: `기존 자리 짐을 ${area}로 옮기기`, done: vacated, now: cur === 'vacate' && !vacated });
      steps.push({ when: fmtRange(it.moveInStart, it.moveInEnd, tz), what: `${area}에서 새 자리로 옮기기`, done: movedIn, now: cur === 'moveIn' && !movedIn });
    } else if (it.kind === 'leave') {
      steps.push({ when: fmtRange(it.vacateStart, it.vacateEnd, tz), what: '자리 비우기', done: vacated, now: !vacated });
    } else if (it.kind === 'new') {
      steps.push({ when: fmtRange(it.moveInStart, it.moveInEnd, tz), what: '새 자리 입주', done: movedIn, now: !movedIn });
    } else {
      steps.push({ when: fmtRange(it.vacateStart, it.vacateEnd, tz), what: '기존 자리 비우고 새 자리로 옮기기', done: movedIn, now: !movedIn });
    }
  }

  return (
    <>
      {d.project.rehearsal && <div className="banner-rehearsal">리허설 중 — 실제 일정이 아닐 수 있습니다 (가상 시각 {fmtTime(now, tz)})</div>}
      <main className="mobile col" style={{ gap: 14 }}>
        <div>
          <div className="small muted">{d.project.name}</div>
          <div className="strong" style={{ fontSize: 18 }}>
            {d.employee.name}님의 자리 이동 안내
          </div>
          <div className="small muted">
            {d.employee.dept} {d.employee.empNo}
          </div>
        </div>

        {changed && (
          <div className="notice warn row">
            <span className="grow">
              <b>일정이 바뀌었습니다.</b> 아래 새 시간을 확인해 주세요.
            </span>
            <button className="btn sm" onClick={ackChange}>
              확인
            </button>
          </div>
        )}

        <div className={`hero ${h.cls}`}>
          <div className="small" style={{ opacity: 0.85 }}>
            {d.live ? STATUS_LABEL[d.live.status] : ''}
          </div>
          <div className="status">{h.title}</div>
          <div className="msg">{h.msg}</div>
        </div>

        {d.kind !== 'stay' && (
          <div className="seat-move">
            <div className="seat-box">
              <div className="cap">기존 자리</div>
              <div className="val">{d.curSeat ? seatLabel(d.curSeat) : '없음(신규 입주)'}</div>
            </div>
            <div className="arrow" style={{ fontSize: 20 }}>
              →
            </div>
            <div className="seat-box">
              <div className="cap">새 자리</div>
              <div className="val">{d.newSeat ? seatLabel(d.newSeat) : '없음(비우기만)'}</div>
            </div>
          </div>
        )}
        {it?.mode === 'staged' && d.stagingArea && (
          <div className="notice info">
            서로의 자리를 기다리는 순서라 짐을 잠시 <b>{d.stagingArea.name}</b>에 두었다가 새 자리로 옮깁니다.
            <div className="small" style={{ marginTop: 4 }}>
              위치: {locLabel({ building: d.stagingArea.building, floor: d.stagingArea.floor, zone: d.stagingArea.zone }) || d.stagingArea.name}
              {d.stagingArea.note ? ` · ${d.stagingArea.note}` : ''}
            </div>
          </div>
        )}

        {steps.length > 0 && (
          <section className="panel">
            <div className="panel-body">
              <ul className="timeline">
                {steps.map((s, i) => (
                  <li key={i} className={s.done ? 'past' : s.now ? 'now' : ''}>
                    <span className="when">{s.when}</span>
                    <span className="grow">
                      {s.what} {s.done && <span className="badge ok">완료</span>}
                    </span>
                  </li>
                ))}
              </ul>
            </div>
          </section>
        )}

        {active && (
          <div className="col">
            {it.kind !== 'new' && (
              <button className={`btn lg block ${!vacated && actNow ? 'primary' : ''}`} disabled={busy || vacated} onClick={() => send('vacated', true)}>
                {vacated ? `기존 자리 비움 ✓ ${fmtTime(d.progress.vacatedAt, tz)}` : it.mode === 'staged' ? '기존 자리 비웠어요 (짐 적치 완료)' : '기존 자리 비웠어요'}
              </button>
            )}
            {it.kind !== 'leave' && (
              <button className={`btn lg block ${!movedIn && actNow && (vacated || it.kind === 'new') ? 'primary' : ''}`} disabled={busy || movedIn} onClick={() => send('movedIn', true)}>
                {movedIn ? `새 자리 도착 ✓ ${fmtTime(d.progress.movedInAt, tz)}` : '새 자리에 도착했어요'}
              </button>
            )}
            {(vacated || movedIn) && (
              <button className="btn ghost sm" disabled={busy} onClick={() => send(movedIn ? 'movedIn' : 'vacated', false)}>
                잘못 눌렀어요 (마지막 기록 취소)
              </button>
            )}
            {it.kind === 'move' && it.mode === 'direct' && (
              <div className="small muted">기존 자리에서 새 자리로 바로 옮기셨다면 ‘새 자리에 도착했어요’만 눌러도 자리 비움이 함께 기록됩니다.</div>
            )}
          </div>
        )}

        <SeatMiniMaps
          floors={d.floors ?? []}
          cur={d.curSeat}
          next={d.newSeat}
          stay={d.kind === 'stay'}
          bgUrl={(id, rev) => `/api/e/${token}/floorplans/${id}/background?v=${rev}`}
        />
        <div className="small faint">
          {d.plan ? `확정 계획 v${d.plan.version}` : '확정 전'} · {fmtTime(d.now, tz)} 기준 · 바뀌면 자동으로 새로 고칩니다
        </div>
      </main>
    </>
  );
}
