import { useMemo, useState } from 'react';
import { api } from '../api.ts';
import { Empty, Modal, useAction, useApi } from '../lib.tsx';
import { useProject, useProjectEvents } from './ProjectShell.tsx';
import type { RosterData } from './Roster.tsx';
import { curSeatRaw, newSeatRaw, seatComplete, seatKey, seatLabel } from '../../../shared/seats.ts';
import type { Employee, Seat } from '../../../shared/types.ts';

type SeatClass = 'empty' | 'emptyToFilled' | 'swap' | 'vacated' | 'stay' | 'fill';
const CLASS_LABEL: Record<SeatClass, [string, string]> = {
  empty: ['처음부터 빈 좌석', 'scheduled'],
  emptyToFilled: ['빈 좌석 → 새 사용자', 'ready'],
  swap: ['사용자 교체', 'purple'],
  vacated: ['비워지는 좌석', 'warn'],
  stay: ['유지(이동 없음)', 'ok'],
  fill: ['새 사용자', 'ready'],
};

interface SeatRow {
  key: string;
  seat: Seat;
  cur: Employee | null;
  next: Employee | null;
  cls: SeatClass;
  registeredEmpty: boolean;
}

export function Seats() {
  const { project } = useProject();
  const { data, reload } = useApi<RosterData>(`/api/projects/${project.id}/employees`);
  useProjectEvents((t) => t === 'data' && reload());
  const [cls, setCls] = useState<SeatClass | ''>('');
  const [floor, setFloor] = useState('');
  const [q, setQ] = useState('');
  const [editing, setEditing] = useState(false);

  const seats = useMemo(() => {
    if (!data) return [];
    const m = new Map<string, SeatRow>();
    const ensure = (s: Seat) => {
      const k = seatKey(s);
      let r = m.get(k);
      if (!r) m.set(k, (r = { key: k, seat: s, cur: null, next: null, cls: 'empty', registeredEmpty: false }));
      return r;
    };
    for (const e of data.employees) {
      const kind = data.kinds[e.id];
      const c = curSeatRaw(e);
      const n = newSeatRaw(e);
      if (seatComplete(c)) ensure(c).cur = e;
      if (kind === 'stay' && seatComplete(c)) ensure(c).next = e;
      else if (seatComplete(n)) ensure(n).next = e;
    }
    for (const s of data.emptySeats) if (seatComplete(s)) ensure(s).registeredEmpty = true;
    for (const r of m.values()) {
      if (r.cur && r.next && r.cur.id === r.next.id) r.cls = 'stay';
      else if (r.cur && r.next) r.cls = 'swap';
      else if (r.cur) r.cls = 'vacated';
      else if (r.next) r.cls = 'emptyToFilled';
      else r.cls = 'empty';
    }
    return [...m.values()].sort((a, b) => a.key.localeCompare(b.key, 'ko', { numeric: true }));
  }, [data]);

  const floors = useMemo(() => [...new Set(seats.map((s) => `${s.seat.building} ${s.seat.floor}`))].sort((a, b) => a.localeCompare(b, 'ko', { numeric: true })), [seats]);
  const counts = useMemo(() => {
    const c: Record<string, number> = {};
    for (const s of seats) c[s.cls] = (c[s.cls] ?? 0) + 1;
    return c;
  }, [seats]);
  const shown = seats.filter(
    (s) =>
      (!cls || s.cls === cls) &&
      (!floor || `${s.seat.building} ${s.seat.floor}` === floor) &&
      (!q || [seatLabel(s.seat), s.cur?.name, s.next?.name].join(' ').toLowerCase().includes(q.toLowerCase())),
  );
  if (!data) return <main className="page" />;
  return (
    <main className="page">
      <div className="page-head">
        <div className="grow">
          <h1>좌석 현황</h1>
          <div className="sub">배치표로 본 좌석별 현재 사용자와 새 사용자. 현재 사용자가 없는 좌석은 처음부터 빈 좌석입니다.</div>
        </div>
        <button className="btn" onClick={() => setEditing(true)}>
          빈 좌석 목록 ({data.emptySeats.length})
        </button>
      </div>
      <div className="stats" style={{ marginBottom: 16 }}>
        {(Object.keys(CLASS_LABEL) as SeatClass[])
          .filter((k) => k !== 'fill')
          .map((k) => (
            <button key={k} type="button" className={`stat ${cls === k ? 'on' : ''}`} onClick={() => setCls(cls === k ? '' : k)} style={{ padding: '8px 12px' }}>
              <div className="label">
                <span className={`badge ${CLASS_LABEL[k][1]}`}>{CLASS_LABEL[k][0]}</span>
              </div>
              <div className="value" style={{ fontSize: 20 }}>
                {(counts[k] ?? 0).toLocaleString()}
              </div>
            </button>
          ))}
      </div>
      <div className="panel">
        <div className="panel-head">
          <input className="input" placeholder="좌석·이름 검색" value={q} onChange={(e) => setQ(e.target.value)} style={{ width: 200 }} />
          <select className="input" value={floor} onChange={(e) => setFloor(e.target.value)}>
            <option value="">모든 층</option>
            {floors.map((f) => (
              <option key={f}>{f}</option>
            ))}
          </select>
          <div className="grow" />
          <span className="small muted">{shown.length.toLocaleString()}석</span>
        </div>
        {shown.length === 0 ? (
          <Empty>해당하는 좌석이 없습니다.</Empty>
        ) : (
          <div className="table-wrap" style={{ maxHeight: 'calc(100vh - 300px)' }}>
            <table className="tbl dense">
              <thead>
                <tr>
                  <th>좌석</th>
                  <th>분류</th>
                  <th>현재 사용자</th>
                  <th>새 사용자</th>
                  <th>빈 좌석 등록</th>
                </tr>
              </thead>
              <tbody>
                {shown.slice(0, 1500).map((s) => (
                  <tr key={s.key}>
                    <td className="seat strong">{seatLabel(s.seat)}</td>
                    <td>
                      <span className={`badge ${CLASS_LABEL[s.cls][1]}`}>{CLASS_LABEL[s.cls][0]}</span>
                    </td>
                    <td>{s.cur ? `${s.cur.name} (${s.cur.empNo})` : <span className="faint">-</span>}</td>
                    <td>{s.next ? `${s.next.name} (${s.next.empNo})` : <span className="faint">-</span>}</td>
                    <td>{s.registeredEmpty ? <span className={`badge ${s.cur ? 'danger' : 'ok'}`}>{s.cur ? '등록됐지만 사용 중' : '등록됨'}</span> : ''}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
      {editing && <EmptySeatsDialog pid={project.id} seats={data.emptySeats} onClose={() => setEditing(false)} onDone={reload} />}
    </main>
  );
}

function EmptySeatsDialog(props: { pid: number; seats: Seat[]; onClose: () => void; onDone: () => void }) {
  const [text, setText] = useState(props.seats.map((s) => [s.building, s.floor, s.zone, s.number].join(', ')).join('\n'));
  const { busy, run } = useAction();
  const parsed = text
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean)
    .map((l) => l.split(/[,\t]/).map((x) => x.trim()));
  const bad = parsed.filter((p) => p.length !== 4 || p.some((x) => !x)).length;
  return (
    <Modal
      title="처음부터 비어 있는 좌석"
      onClose={props.onClose}
      foot={
        <>
          <button className="btn" onClick={props.onClose}>
            취소
          </button>
          <button
            className="btn primary"
            disabled={busy || bad > 0}
            onClick={() =>
              run(
                () =>
                  api('PUT', `/api/projects/${props.pid}/empty-seats`, {
                    seats: parsed.map(([building, floor, zone, number]) => ({ building, floor, zone, number })),
                  }),
                '저장했습니다.',
              ).then((r) => {
                if (r) {
                  props.onDone();
                  props.onClose();
                }
              })
            }
          >
            저장 ({parsed.length}석)
          </button>
        </>
      }
    >
      <div className="col">
        <div className="small muted">
          한 줄에 한 좌석: <b>건물, 층, 구역, 좌석</b> (엑셀에서 네 칸을 복사해 붙여 넣어도 됩니다). 목록이 있으면, 목록에 없고 현재 사용자도 없는 새 좌석을 경고로 알려 줍니다.
        </div>
        <textarea className="input mono" rows={14} value={text} onChange={(e) => setText(e.target.value)} placeholder={'별관, 2, B, 7\n별관, 2, B, 8'} />
        {bad > 0 && <div className="notice danger">네 칸이 모두 채워지지 않은 줄이 {bad}개 있습니다.</div>}
      </div>
    </Modal>
  );
}
