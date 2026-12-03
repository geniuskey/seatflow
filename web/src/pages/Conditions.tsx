import { useEffect, useState } from 'react';
import { del, patch, post } from '../api.ts';
import { confirmDialog, Empty, Link, useAction, useApi } from '../lib.tsx';
import { useProject, useProjectEvents } from './ProjectShell.tsx';
import type { CapacityWindow, SharedResource, StagingArea, TimeWindow } from '../../../shared/types.ts';

interface CondData {
  areas: StagingArea[];
  resources: SharedResource[];
}

function splitLocal(s: string): [string, string] {
  return [s.slice(0, 10), s.slice(11, 16)];
}

export function Conditions() {
  const { project, reloadProject } = useProject();
  const pid = project.id;
  const { data, reload } = useApi<CondData>(`/api/projects/${pid}/conditions`);
  useProjectEvents((t) => t === 'data' && reload());
  const { busy, run } = useAction();
  const s = project.settings;
  const [slot, setSlot] = useState(s.slotMinutes);
  const [grace, setGrace] = useState(s.graceMinutes);
  const [tz, setTz] = useState(s.timezone);
  const [name, setName] = useState(project.name);
  const [windows, setWindows] = useState<TimeWindow[]>(s.windows);
  useEffect(() => {
    setSlot(s.slotMinutes);
    setGrace(s.graceMinutes);
    setTz(s.timezone);
    setWindows(s.windows);
    setName(project.name);
  }, [project.dataRev, project.updatedAt]);

  const saveBasics = () =>
    run(async () => {
      await patch(`/api/projects/${pid}`, { name, settings: { slotMinutes: slot, graceMinutes: grace, timezone: tz, windows } });
      reloadProject();
    }, '저장했습니다.');

  return (
    <main className="page">
      <div className="page-head">
        <div className="grow">
          <h1>이사 조건</h1>
          <div className="sub">이사 가능 시간, 임시 적치 공간, 엘리베이터 같은 공유 자원의 시간대별 한도를 정합니다.</div>
        </div>
      </div>
      <div className="grid two">
        <section className="panel">
          <div className="panel-head">
            <h2>기본 · 이사 가능 시간</h2>
            <div className="grow" />
            <button className="btn primary sm" disabled={busy} onClick={saveBasics}>
              저장
            </button>
          </div>
          <div className="panel-body col">
            <label className="field">
              <span>프로젝트 이름</span>
              <input className="input" value={name} onChange={(e) => setName(e.target.value)} />
            </label>
            <div className="row">
              <label className="field grow">
                <span>시간대 단위(분)</span>
                <input className="input" type="number" min={5} max={240} value={slot} onChange={(e) => setSlot(Number(e.target.value))} />
              </label>
              <label className="field grow">
                <span>지연 판정 유예(분)</span>
                <input className="input" type="number" min={0} max={240} value={grace} onChange={(e) => setGrace(Number(e.target.value))} />
              </label>
              <label className="field grow">
                <span>시간대(지역)</span>
                <input className="input" value={tz} onChange={(e) => setTz(e.target.value)} />
              </label>
            </div>
            <div className="small muted">
              짐 한 번 옮기기를 시간대 하나로 잡습니다. 배정 시간대가 끝나고 유예 시간까지 지나도 자리를 비우지 않으면 ‘지연’으로 봅니다.
            </div>
            <div>
              <div className="strong" style={{ marginBottom: 6 }}>
                이사 가능 시간
              </div>
              {windows.length === 0 && <div className="notice warn">이사 가능 시간을 하나 이상 추가하세요.</div>}
              {windows.map((w, i) => {
                const [d, st] = splitLocal(w.start);
                const [d2, en] = splitLocal(w.end);
                const set = (nw: TimeWindow) => setWindows(windows.map((x, k) => (k === i ? nw : x)));
                return (
                  <div className="row" key={i} style={{ marginBottom: 6, flexWrap: 'nowrap' }}>
                    <input className="input" type="date" value={d} onChange={(e) => set({ start: `${e.target.value}T${st}`, end: `${d2 === d ? e.target.value : d2}T${en}` })} />
                    <input className="input" type="time" value={st} onChange={(e) => set({ ...w, start: `${d}T${e.target.value}` })} />
                    <span className="muted">~</span>
                    <input className="input" type="time" value={en} onChange={(e) => set({ ...w, end: `${d2}T${e.target.value}` })} />
                    <button className="btn ghost sm" onClick={() => setWindows(windows.filter((_, k) => k !== i))}>
                      ✕
                    </button>
                  </div>
                );
              })}
              <button
                className="btn sm"
                onClick={() => {
                  const last = windows[windows.length - 1];
                  const d = last ? last.start.slice(0, 10) : new Date().toISOString().slice(0, 10);
                  setWindows([...windows, { start: `${d}T13:00`, end: `${d}T18:00` }]);
                }}
              >
                + 시간 추가
              </button>
              <div className="small muted" style={{ marginTop: 6 }}>
                점심시간처럼 이사하지 않는 시간은 빼고 나눠서 넣으세요. 여러 날짜도 됩니다.
              </div>
            </div>
          </div>
        </section>

        <section className="panel">
          <div className="panel-head">
            <h2>임시 적치 공간</h2>
            <div className="grow" />
            <button
              className="btn sm"
              onClick={() => run(() => post(`/api/projects/${pid}/areas`, { name: '임시 적치 공간', building: '', floor: '', zone: '', capacity: 4 }).then(reload))}
            >
              + 추가
            </button>
          </div>
          <div className="panel-body tight">
            {!data?.areas.length ? (
              <Empty>
                없음. 서로의 자리를 기다리는 순환이 있으면 한 명의 짐을 잠시 둘 곳이 필요합니다.
              </Empty>
            ) : (
              <div className="table-wrap">
              <table className="tbl">
                <thead>
                  <tr>
                    <th>이름</th>
                    <th>건물</th>
                    <th>층</th>
                    <th>위치</th>
                    <th>수용(명분)</th>
                    <th />
                  </tr>
                </thead>
                <tbody>
                  {data.areas.map((a) => (
                    <AreaRow key={a.id} a={a} pid={pid} onChange={reload} />
                  ))}
                </tbody>
              </table>
              </div>
            )}
            <div className="small muted" style={{ padding: '8px 16px' }}>
              짐을 들여놓은 시간대부터 새 자리로 가져간 시간대까지 한 명분을 차지하는 것으로 계산합니다.
            </div>
          </div>
        </section>

        <section className="panel" style={{ gridColumn: '1 / -1' }}>
          <div className="panel-head">
            <h2>공유 자원 (엘리베이터·운반 인력 등)</h2>
            <div className="grow" />
            <button
              className="btn sm"
              onClick={() => run(() => post(`/api/projects/${pid}/resources`, { name: '엘리베이터', building: '', appliesTo: 'cross_floor', capacity: 4, windows: [] }).then(reload))}
            >
              + 추가
            </button>
          </div>
          <div className="panel-body col">
            {!data?.resources.length && <Empty>없음. 한도 없이 동시에 이동할 수 있다고 봅니다.</Empty>}
            {data?.resources.map((r) => (
              <ResourceCard key={r.id} r={r} pid={pid} date={windows[0]?.start.slice(0, 10) ?? ''} onChange={reload} />
            ))}
            <div className="small muted">
              한도는 <b>한 시간대에 동시에 진행할 수 있는 짐 옮기기 수</b>입니다. ‘층 이동 시 사용’은 다른 층·건물로 옮길 때만 쓰는 엘리베이터, ‘모든 이동’은 운반 인력·카트처럼 모든 이동이 쓰는 자원입니다.
            </div>
          </div>
        </section>

        <section className="panel">
          <div className="panel-head">
            <h2>직원별 시간 조건</h2>
          </div>
          <div className="panel-body col">
            <div>
              직원별 <b>이동 불가 시간</b>, <b>지정 이동 시간</b>, <b>임시 적치 지정/불가</b>는 배치표의 해당 열에서 입력합니다. 엑셀로 올려도 됩니다.
            </div>
            <div className="small muted">예: “12:00~13:00” (모든 이사일), “2026-12-12 10:00~11:00, 15:00~15:30”</div>
            <div>
              <Link to={`/p/${pid}/roster?filter=time`} className="btn sm">
                시간 조건이 있는 직원 보기
              </Link>
            </div>
          </div>
        </section>

        <RehearsalPanel />
      </div>
    </main>
  );
}

function AreaRow({ a, pid, onChange }: { a: StagingArea; pid: number; onChange: () => void }) {
  const [f, setF] = useState(a);
  useEffect(() => setF(a), [a]);
  const { run } = useAction();
  const save = (nf: StagingArea) => {
    if (JSON.stringify(nf) === JSON.stringify(a)) return;
    void run(() => patch(`/api/projects/${pid}/areas/${a.id}`, nf).then(onChange));
  };
  const input = (k: keyof StagingArea, w: number, type = 'text') => (
    <input
      className="input sm"
      style={{ width: w }}
      type={type}
      value={String(f[k] ?? '')}
      onChange={(e) => setF({ ...f, [k]: type === 'number' ? Number(e.target.value) : e.target.value })}
      onBlur={() => save(f)}
    />
  );
  return (
    <tr>
      <td>{input('name', 150)}</td>
      <td>{input('building', 70)}</td>
      <td>{input('floor', 50)}</td>
      <td>{input('zone', 90)}</td>
      <td>{input('capacity', 70, 'number')}</td>
      <td>
        <button className="btn ghost sm" onClick={() => confirmDialog(`${a.name}을(를) 지울까요?`) && run(() => del(`/api/projects/${pid}/areas/${a.id}`).then(onChange))}>
          ✕
        </button>
      </td>
    </tr>
  );
}

function ResourceCard({ r, pid, date, onChange }: { r: SharedResource; pid: number; date: string; onChange: () => void }) {
  const [f, setF] = useState(r);
  useEffect(() => setF(r), [r]);
  const { busy, run } = useAction();
  const dirty = JSON.stringify(f) !== JSON.stringify(r);
  const setWin = (i: number, w: CapacityWindow) => setF({ ...f, windows: f.windows.map((x, k) => (k === i ? w : x)) });
  return (
    <div className="cycle">
      <div className="row">
        <input className="input" style={{ width: 200 }} value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} />
        <label className="row small">
          건물
          <input className="input sm" style={{ width: 80 }} placeholder="전체" value={f.building} onChange={(e) => setF({ ...f, building: e.target.value })} />
        </label>
        <select className="input sm" value={f.appliesTo} onChange={(e) => setF({ ...f, appliesTo: e.target.value as SharedResource['appliesTo'] })}>
          <option value="cross_floor">층 이동 시 사용</option>
          <option value="all">모든 이동</option>
        </select>
        <label className="row small">
          기본 한도
          <input className="input sm" style={{ width: 64 }} type="number" min={0} value={f.capacity} onChange={(e) => setF({ ...f, capacity: Number(e.target.value) })} />
          건/시간대
        </label>
        <div className="grow" />
        <button className="btn primary sm" disabled={!dirty || busy} onClick={() => run(() => patch(`/api/projects/${pid}/resources/${r.id}`, f).then(onChange), '저장했습니다.')}>
          저장
        </button>
        <button className="btn ghost sm" onClick={() => confirmDialog(`${r.name}을(를) 지울까요?`) && run(() => del(`/api/projects/${pid}/resources/${r.id}`).then(onChange))}>
          ✕
        </button>
      </div>
      <div style={{ marginTop: 8 }}>
        {f.windows.map((w, i) => {
          const [d, st] = splitLocal(w.start);
          const [, en] = splitLocal(w.end);
          return (
            <div className="row small" key={i} style={{ marginBottom: 4 }}>
              <input className="input sm" type="date" value={d} onChange={(e) => setWin(i, { ...w, start: `${e.target.value}T${st}`, end: `${e.target.value}T${en}` })} />
              <input className="input sm" type="time" value={st} onChange={(e) => setWin(i, { ...w, start: `${d}T${e.target.value}` })} />~
              <input className="input sm" type="time" value={en} onChange={(e) => setWin(i, { ...w, end: `${d}T${e.target.value}` })} />
              한도
              <input className="input sm" style={{ width: 60 }} type="number" min={0} value={w.capacity} onChange={(e) => setWin(i, { ...w, capacity: Number(e.target.value) })} />
              <button className="btn ghost sm" onClick={() => setF({ ...f, windows: f.windows.filter((_, k) => k !== i) })}>
                ✕
              </button>
            </div>
          );
        })}
        <button className="btn ghost sm" onClick={() => setF({ ...f, windows: [...f.windows, { start: `${date}T12:00`, end: `${date}T13:00`, capacity: 1 }] })}>
          + 시간대별 한도
        </button>
      </div>
    </div>
  );
}

function RehearsalPanel() {
  const { project, reloadProject } = useProject();
  const { busy, run } = useAction();
  const on = project.settings.rehearsal;
  return (
    <section className="panel">
      <div className="panel-head">
        <h2>리허설 모드</h2>
        <span className={`badge ${on ? 'purple' : ''}`}>{on ? '켜짐' : '꺼짐'}</span>
      </div>
      <div className="panel-body col">
        <div>이사 전에 가상 시각으로 당일 진행(자리 비움·지연·재조정)을 연습합니다. 켜져 있는 동안 모든 화면 위에 표시가 나옵니다.</div>
        <div className="row">
          <button
            className={`btn ${on ? '' : 'primary'}`}
            disabled={busy}
            onClick={() => run(() => patch(`/api/projects/${project.id}`, { settings: { rehearsal: !on } }).then(reloadProject))}
          >
            {on ? '리허설 끄기(실제 시각)' : '리허설 켜기'}
          </button>
          {on && (
            <button
              className="btn danger"
              disabled={busy}
              onClick={() => confirmDialog('리허설 중 기록한 자리 비움·이동 완료를 모두 지울까요?') && run(() => post(`/api/projects/${project.id}/reset-progress`), '진행 기록을 지웠습니다.')}
            >
              진행 기록 지우기
            </button>
          )}
        </div>
        {on && <div className="small muted">가상 시각은 ‘당일 현황’ 화면 위쪽에서 바꿉니다.</div>}
      </div>
    </section>
  );
}
