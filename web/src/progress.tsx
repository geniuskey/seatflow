import { useState } from 'react';
import { post } from './api.ts';
import { confirmDialog, Modal, useAction, useApi } from './lib.tsx';
import { seatLabel } from '../../shared/seats.ts';
import { epochToLocal, fmtDateTime, fmtRange, fmtTime } from '../../shared/time.ts';
import type { LiveEmployee, LiveSnapshot, LiveStep, PlanItem, StagingArea } from '../../shared/types.ts';

export function stepLabel(step: LiveStep | null, it: Pick<PlanItem, 'mode' | 'kind'> | undefined): string {
  if (!step) return '';
  if (step === 'move') return '자리 이동';
  if (step === 'vacate') return it?.mode === 'staged' ? '적치 공간으로 짐 반입' : '자리 비움';
  return it?.mode === 'staged' ? '적치 공간 → 새 자리' : it?.kind === 'new' ? '새 자리 입주' : '새 자리 도착';
}

/** 운영자·현장 담당자용 상태 설명 한 줄 */
export function liveDetail(le: LiveEmployee, it: PlanItem | undefined, name: (id: number | null) => string, tz: string): string {
  const step = stepLabel(le.step, it);
  switch (le.status) {
    case 'done':
      return `완료 ${fmtTime(le.movedInAt ?? le.vacatedAt, tz)}`;
    case 'in_progress':
      return `기존 자리 비움 ${fmtTime(le.vacatedAt, tz)} · 새 자리 도착 기록 대기`;
    case 'staged':
      return `짐 적치 중 · 새 자리 ${fmtRange(le.stepStart, le.stepEnd, tz)} 예정`;
    case 'ready':
      return `${step} 가능 (배정 ${fmtRange(le.stepStart, le.stepEnd, tz)})`;
    case 'waiting':
      if (le.waitReason === 'seat') {
        const root = le.rootCauseId !== null && le.rootCauseId !== le.waitingForId ? ` · 원인: ${name(le.rootCauseId)}` : '';
        return `${seatLabel(le.waitingSeat)} 비움 대기 (${name(le.waitingForId)})${root}`;
      }
      if (le.waitReason === 'capacity') return `${le.capacityName ?? '공유 자원'} 한도가 차서 잠시 대기`;
      if (le.waitReason === 'staging') return `${le.capacityName ?? '적치 공간'} 자리가 나기를 대기`;
      return '이사 가능 시간이 아님 — 다음 이사 시간에 진행';
    case 'delayed':
      return `${step} ${le.overdueMinutes}분 지연 (예정 ${fmtRange(le.stepStart, le.stepEnd, tz)})`;
    case 'scheduled':
      return `${step} ${fmtRange(le.stepStart, le.stepEnd, tz)} 예정`;
    case 'unplanned':
      return '일정이 정해지지 않았습니다 — 운영자 확인 필요';
  }
}

export const STATUS_ORDER: LiveEmployee['status'][] = ['delayed', 'ready', 'in_progress', 'waiting', 'staged', 'scheduled', 'unplanned', 'done'];

/** 현장 기록(자리 비움 / 새 자리 도착) */
export function useRecord(pid: number, by?: string) {
  const { busy, run } = useAction();
  const record = (eid: number, field: 'vacated' | 'movedIn', value: boolean, extra: { at?: string; note?: string } = {}) =>
    run(
      () => post<{ ok: true; snapshot: LiveSnapshot }>(`/api/projects/${pid}/progress/${eid}`, { field, value, by, ...extra }),
      value ? (field === 'vacated' ? '자리 비움을 기록했습니다.' : '새 자리 도착을 기록했습니다.') : '기록을 취소했습니다.',
    );
  return { busy, record };
}

const FIELD_LABEL = { vacated: '기존 자리 비움', movedIn: '새 자리 도착' } as const;

/** 대신 기록하거나 시각을 정정하는 창 */
export function RecordDialog(props: {
  pid: number;
  tz: string;
  now: number;
  name: string;
  item: PlanItem;
  le: LiveEmployee | undefined;
  area: StagingArea | undefined;
  by?: string;
  onClose: () => void;
  onDone: () => void;
}) {
  const { item: it, tz } = props;
  const log = useApi<{ log: { field: string; value: number | null; actor: string; at: number; note: string }[] }>(`/api/projects/${props.pid}/progress/${it.employeeId}/log`);
  const { busy, record } = useRecord(props.pid, props.by);
  const [note, setNote] = useState('');
  const fields = (['vacated', 'movedIn'] as const).filter((f) => !(f === 'vacated' && it.kind === 'new') && !(f === 'movedIn' && it.kind === 'leave'));
  const [times, setTimes] = useState<Record<string, string>>(() => {
    const nowLocal = epochToLocal(props.now, tz);
    return {
      vacated: props.le?.vacatedAt ? epochToLocal(props.le.vacatedAt, tz) : nowLocal,
      movedIn: props.le?.movedInAt ? epochToLocal(props.le.movedInAt, tz) : nowLocal,
    };
  });
  const done = () => {
    log.reload();
    props.onDone();
  };
  return (
    <Modal
      title={`${props.name} 진행 기록`}
      onClose={props.onClose}
      foot={
        <button className="btn" onClick={props.onClose}>
          닫기
        </button>
      }
    >
      <div className="col">
        <div className="small">
          {it.from ? seatLabel(it.from) : '신규'} → {it.mode === 'staged' && props.area ? `${props.area.name} → ` : ''}
          {it.to ? seatLabel(it.to) : '(비우기만)'}
        </div>
        {fields.map((f) => {
          const at = f === 'vacated' ? props.le?.vacatedAt : props.le?.movedInAt;
          return (
            <div key={f} className="cycle">
              <div className="row between">
                <span className="strong">{FIELD_LABEL[f]}</span>
                {at ? <span className="badge ok">{fmtDateTime(at, tz)}</span> : <span className="badge">기록 없음</span>}
              </div>
              <div className="row" style={{ marginTop: 8 }}>
                <input
                  className="input sm"
                  type="datetime-local"
                  value={times[f]}
                  onChange={(e) => setTimes({ ...times, [f]: e.target.value })}
                />
                <button
                  className="btn sm primary"
                  disabled={busy || !times[f]}
                  onClick={() => record(it.employeeId, f, true, { at: times[f], note }).then((r) => r && done())}
                >
                  {at ? '시각 정정' : '이 시각으로 기록'}
                </button>
                {at && (
                  <button
                    className="btn sm danger"
                    disabled={busy}
                    onClick={() =>
                      confirmDialog(`${FIELD_LABEL[f]} 기록을 취소할까요?${f === 'vacated' && props.le?.movedInAt ? ' 새 자리 도착 기록도 함께 취소됩니다.' : ''}`) &&
                      record(it.employeeId, f, false, { note }).then((r) => r && done())
                    }
                  >
                    기록 취소
                  </button>
                )}
              </div>
            </div>
          );
        })}
        <label className="field">
          <span>메모(선택)</span>
          <input className="input" value={note} onChange={(e) => setNote(e.target.value)} placeholder="예: 본인 요청으로 대신 기록" maxLength={300} />
        </label>
        <div>
          <div className="small strong" style={{ marginBottom: 4 }}>
            기록 이력
          </div>
          {!log.data?.log.length ? (
            <div className="small muted">없음</div>
          ) : (
            <ul className="small" style={{ margin: 0, paddingLeft: 18 }}>
              {log.data.log.map((l, i) => (
                <li key={i}>
                  {fmtDateTime(l.at, tz)} · {l.actor} · {FIELD_LABEL[l.field as 'vacated'] ?? l.field} {l.value ? fmtTime(l.value, tz) : '취소'}
                  {l.note ? ` · ${l.note}` : ''}
                </li>
              ))}
            </ul>
          )}
        </div>
      </div>
    </Modal>
  );
}
