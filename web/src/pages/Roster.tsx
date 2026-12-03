import { memo, useEffect, useMemo, useRef, useState } from 'react';
import { api, download, patch, post } from '../api.ts';
import { confirmDialog, Empty, Modal, useAction, useApi, useQueryParam, useToast } from '../lib.tsx';
import { useProject, useProjectEvents } from './ProjectShell.tsx';
import { KIND_LABEL } from '../../../shared/seats.ts';
import type { Employee, EmployeeKind, Issue, Seat } from '../../../shared/types.ts';

export interface RosterData {
  employees: Employee[];
  issues: Issue[];
  errorCount: number;
  warningCount: number;
  kinds: Record<number, EmployeeKind | null>;
  emptySeats: Seat[];
  dataRev: number;
}

type Key = Exclude<keyof Employee, 'id' | 'token' | 'rowNo'>;
const COLS: { key: Key; label: string; group?: 'cur' | 'new'; w?: number; select?: [string, string][] }[] = [
  { key: 'empNo', label: '사번', w: 96 },
  { key: 'name', label: '이름', w: 80 },
  { key: 'dept', label: '부서', w: 110 },
  { key: 'kindInput', label: '구분', w: 80 },
  { key: 'curBuilding', label: '건물', group: 'cur', w: 70 },
  { key: 'curFloor', label: '층', group: 'cur', w: 44 },
  { key: 'curZone', label: '구역', group: 'cur', w: 50 },
  { key: 'curNumber', label: '좌석', group: 'cur', w: 50 },
  { key: 'newBuilding', label: '건물', group: 'new', w: 70 },
  { key: 'newFloor', label: '층', group: 'new', w: 44 },
  { key: 'newZone', label: '구역', group: 'new', w: 50 },
  { key: 'newNumber', label: '좌석', group: 'new', w: 50 },
  { key: 'unavailableText', label: '이동 불가 시간', w: 150 },
  { key: 'mandatoryText', label: '지정 이동 시간', w: 150 },
  {
    key: 'stagingPref',
    label: '임시 적치',
    w: 70,
    select: [
      ['auto', '자동'],
      ['force', '지정'],
      ['forbid', '불가'],
    ],
  },
  { key: 'note', label: '비고', w: 120 },
];

const FIELD_COLS: Record<string, Key[]> = {
  empNo: ['empNo'],
  name: ['name'],
  kindInput: ['kindInput'],
  cur: ['curBuilding', 'curFloor', 'curZone', 'curNumber'],
  new: ['newBuilding', 'newFloor', 'newZone', 'newNumber'],
  unavailableText: ['unavailableText'],
  mandatoryText: ['mandatoryText'],
  stagingPref: ['stagingPref'],
};

const FILTERS: [string, string][] = [
  ['', '전체'],
  ['issues', '문제 있는 행'],
  ['errors', '오류만'],
  ['move', '이동'],
  ['new', '신규 입주'],
  ['leave', '비우기만'],
  ['stay', '유지(이동 없음)'],
  ['time', '시간 조건 있음'],
  ['staging', '임시 적치 설정'],
];

const PAGE = 100;

export function Roster() {
  const { project } = useProject();
  const pid = project.id;
  const { data, error, reload, setData } = useApi<RosterData>(`/api/projects/${pid}/employees`);
  useProjectEvents((t) => t === 'data' && reload());
  const [filter, setFilter] = useQueryParam('filter');
  const [q, setQ] = useState('');
  const [focus, setFocus] = useState<number[] | null>(null);
  const [page, setPage] = useState(0);
  const [uploading, setUploading] = useState(false);
  const [adding, setAdding] = useState(false);
  const [showIssues, setShowIssues] = useState(true);
  const { run } = useAction();
  const toast = useToast();

  const issuesByEmp = useMemo(() => {
    const m = new Map<number, Issue[]>();
    for (const i of data?.issues ?? []) for (const id of i.employeeIds) m.set(id, [...(m.get(id) ?? []), i]);
    return m;
  }, [data]);

  const rows = useMemo(() => {
    if (!data) return [];
    const needle = q.trim().toLowerCase();
    const focusSet = focus ? new Set(focus) : null;
    return data.employees.filter((e) => {
      if (focusSet && !focusSet.has(e.id)) return false;
      const kind = data.kinds[e.id];
      const iss = issuesByEmp.get(e.id);
      if (filter === 'issues' && !iss) return false;
      if (filter === 'errors' && !iss?.some((i) => i.severity === 'error')) return false;
      if (['move', 'new', 'leave', 'stay'].includes(filter) && kind !== filter) return false;
      if (filter === 'time' && !e.unavailableText && !e.mandatoryText) return false;
      if (filter === 'staging' && e.stagingPref === 'auto') return false;
      if (needle) {
        const hay = [e.empNo, e.name, e.dept, e.curBuilding, e.curFloor, e.curZone, e.curNumber, e.newBuilding, e.newFloor, e.newZone, e.newNumber, e.note].join(' ').toLowerCase();
        if (!hay.includes(needle)) return false;
      }
      return true;
    });
  }, [data, q, filter, focus, issuesByEmp]);
  useEffect(() => setPage(0), [q, filter, focus]);

  const counts = useMemo(() => {
    const c: Record<string, number> = { move: 0, new: 0, leave: 0, stay: 0 };
    for (const k of Object.values(data?.kinds ?? {})) if (k) c[k]++;
    return c;
  }, [data]);

  const save = async (e: Employee, key: Key, value: string) => {
    if (e[key] === value) return;
    setData((d) => (d ? { ...d, employees: d.employees.map((x) => (x.id === e.id ? { ...x, [key]: value } : x)) } : d));
    try {
      await patch(`/api/projects/${pid}/employees/${e.id}`, { [key]: value });
      reload();
    } catch (x) {
      toast((x as Error).message, 'error');
      reload();
    }
  };
  const remove = (e: Employee) => {
    if (!confirmDialog(`${e.name || e.empNo || '이 직원'}을(를) 배치표에서 지울까요?`)) return;
    void run(() => post(`/api/projects/${pid}/employees/delete`, { ids: [e.id] }).then(reload), '지웠습니다.');
  };

  if (error) return <main className="page notice danger">{error.message}</main>;
  if (!data) return <main className="page" />;
  const pageRows = rows.slice(page * PAGE, (page + 1) * PAGE);
  const pages = Math.ceil(rows.length / PAGE);

  return (
    <main className="page">
      <div className="page-head">
        <div className="grow">
          <h1>배치표</h1>
          <div className="sub">
            직원별 현재 좌석과 새 좌석. 칸을 누르면 바로 고칠 수 있습니다. 좌석은 건물·층·구역·좌석으로 구분합니다.
          </div>
        </div>
        <button className="btn" onClick={() => download(`/api/projects/${pid}/template.xlsx`)}>
          양식 내려받기
        </button>
        <button className="btn" onClick={() => download(`/api/projects/${pid}/employees.xlsx`)} disabled={!data.employees.length}>
          배치표 내려받기
        </button>
        <button className="btn" onClick={() => download(`/api/projects/${pid}/links.xlsx`)} disabled={!data.employees.length}>
          직원 안내 링크
        </button>
        <button className="btn" onClick={() => setAdding(true)}>
          직원 추가
        </button>
        <button className="btn primary" onClick={() => setUploading(true)}>
          엑셀 올리기
        </button>
      </div>

      <div className="stats" style={{ marginBottom: 16 }}>
        <StatChip label="전체" value={data.employees.length} on={!filter} onClick={() => setFilter('')} />
        <StatChip label="이동" value={counts.move} on={filter === 'move'} onClick={() => setFilter('move')} />
        <StatChip label="신규 입주" value={counts.new} on={filter === 'new'} onClick={() => setFilter('new')} />
        <StatChip label="비우기만" value={counts.leave} on={filter === 'leave'} onClick={() => setFilter('leave')} />
        <StatChip label="유지(이동 없음)" value={counts.stay} on={filter === 'stay'} onClick={() => setFilter('stay')} />
        <StatChip label="오류" value={data.errorCount} tone={data.errorCount ? 'danger' : 'ok'} on={filter === 'errors'} onClick={() => setFilter('errors')} />
        <StatChip label="경고" value={data.warningCount} tone={data.warningCount ? 'warn' : undefined} on={filter === 'issues'} onClick={() => setFilter('issues')} />
      </div>

      {data.issues.length > 0 && (
        <div className="panel" style={{ marginBottom: 16 }}>
          <div className="panel-head">
            <h2>계획 전에 확인할 문제</h2>
            <span className={`badge ${data.errorCount ? 'danger' : 'warn'}`}>
              오류 {data.errorCount} · 경고 {data.warningCount}
            </span>
            <div className="spacer grow" />
            <span className="small muted">항목을 누르면 해당 행만 보여 줍니다</span>
            <button className="btn ghost sm" onClick={() => setShowIssues((v) => !v)}>
              {showIssues ? '접기' : '펼치기'}
            </button>
          </div>
          {showIssues && (
            <ul className="issue-list">
              {data.issues.map((i, k) => (
                <li key={k} onClick={() => i.employeeIds.length && setFocus(i.employeeIds)}>
                  <span className={`badge ${i.severity === 'error' ? 'danger' : 'warn'}`}>{i.severity === 'error' ? '오류' : '경고'}</span>
                  <span className="grow">{i.message}</span>
                  <span className="rows">{i.rowNos.filter((r) => r !== null).length ? `행 ${i.rowNos.filter((r) => r !== null).join(', ')}` : ''}</span>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}

      <div className="panel">
        <div className="panel-head">
          <input className="input" placeholder="이름·사번·부서·좌석 검색" value={q} onChange={(e) => setQ(e.target.value)} style={{ width: 240 }} />
          <select className="input" value={filter} onChange={(e) => setFilter(e.target.value)}>
            {FILTERS.map(([v, l]) => (
              <option key={v} value={v}>
                {l}
              </option>
            ))}
          </select>
          {focus && (
            <button className="chip on" onClick={() => setFocus(null)}>
              선택한 문제의 {focus.length}명만 보는 중 ✕
            </button>
          )}
          <div className="grow" />
          <span className="muted small">{rows.length.toLocaleString()}명</span>
        </div>
        {data.employees.length === 0 ? (
          <Empty>
            배치표가 비어 있습니다. <b>양식 내려받기</b>로 엑셀 양식을 받아 채운 뒤 <b>엑셀 올리기</b>를 누르세요.
          </Empty>
        ) : (
          <div className="table-wrap" style={{ maxHeight: 'calc(100vh - 260px)' }}>
            <table className="tbl dense">
              <thead>
                <tr>
                  <th rowSpan={2}>행</th>
                  {COLS.slice(0, 4).map((c) => (
                    <th key={c.key} rowSpan={2}>
                      {c.label}
                    </th>
                  ))}
                  <th colSpan={4} className="group-start">
                    현재 좌석
                  </th>
                  <th colSpan={4} className="group-start">
                    새 좌석
                  </th>
                  {COLS.slice(12).map((c, i) => (
                    <th key={c.key} rowSpan={2} className={i === 0 ? 'group-start' : ''}>
                      {c.label}
                    </th>
                  ))}
                  <th rowSpan={2}>문제</th>
                  <th rowSpan={2} />
                </tr>
                <tr>
                  {COLS.slice(4, 12).map((c, i) => (
                    <th key={c.key} className={i % 4 === 0 ? 'group-start' : ''} style={{ top: 31 }}>
                      {c.label}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {pageRows.map((e) => (
                  <RosterRow key={e.id} e={e} kind={data.kinds[e.id] ?? null} issues={issuesByEmp.get(e.id)} onSave={save} onRemove={remove} />
                ))}
              </tbody>
            </table>
          </div>
        )}
        {pages > 1 && (
          <div className="pager">
            <button className="btn sm" disabled={page === 0} onClick={() => setPage(page - 1)}>
              이전
            </button>
            <span className="small muted">
              {page + 1} / {pages} 쪽
            </span>
            <button className="btn sm" disabled={page >= pages - 1} onClick={() => setPage(page + 1)}>
              다음
            </button>
          </div>
        )}
      </div>
      {uploading && <UploadDialog pid={pid} hasRows={data.employees.length > 0} onClose={() => setUploading(false)} onDone={reload} />}
      {adding && <AddDialog pid={pid} onClose={() => setAdding(false)} onDone={reload} />}
    </main>
  );
}

function StatChip(props: { label: string; value: number; tone?: string; on?: boolean; onClick: () => void }) {
  return (
    <button type="button" className={`stat ${props.tone ?? ''} ${props.on ? 'on' : ''}`} onClick={props.onClick} style={{ padding: '8px 12px' }}>
      <div className="label">{props.label}</div>
      <div className="value" style={{ fontSize: 20 }}>
        {props.value.toLocaleString()}
      </div>
    </button>
  );
}

const RosterRow = memo(function RosterRow(props: {
  e: Employee;
  kind: EmployeeKind | null;
  issues: Issue[] | undefined;
  onSave: (e: Employee, key: Key, v: string) => void;
  onRemove: (e: Employee) => void;
}) {
  const { e, kind, issues } = props;
  const bad = new Set<string>();
  for (const i of issues ?? []) if (i.severity === 'error') for (const k of FIELD_COLS[i.field ?? ''] ?? []) bad.add(k);
  const hasErr = issues?.some((i) => i.severity === 'error');
  return (
    <tr className={hasErr ? 'err' : issues ? 'warnrow' : ''}>
      <td className="faint num">{e.rowNo ?? '-'}</td>
      {COLS.map((c, idx) => (
        <EditCell
          key={c.key}
          value={String(e[c.key] ?? '')}
          select={c.select}
          width={c.w}
          bad={bad.has(c.key)}
          groupStart={idx === 4 || idx === 8 || idx === 12}
          placeholder={c.key === 'kindInput' && kind ? KIND_LABEL[kind] : undefined}
          onSave={(v) => props.onSave(e, c.key, v)}
        />
      ))}
      <td style={{ maxWidth: 260 }}>
        {issues?.map((i, k) => (
          <div key={k} className={`small ${i.severity === 'error' ? 'danger-text' : 'warn-text'}`} title={i.message}>
            {i.message.length > 60 ? `${i.message.slice(0, 60)}…` : i.message}
          </div>
        ))}
      </td>
      <td>
        <button className="btn ghost sm" title="지우기" onClick={() => props.onRemove(e)}>
          ✕
        </button>
      </td>
    </tr>
  );
});

function EditCell(props: {
  value: string;
  onSave: (v: string) => void;
  select?: [string, string][];
  width?: number;
  bad?: boolean;
  groupStart?: boolean;
  placeholder?: string;
}) {
  const [editing, setEditing] = useState(false);
  const [v, setV] = useState(props.value);
  const ref = useRef<HTMLInputElement & HTMLSelectElement>(null);
  useEffect(() => {
    if (editing) ref.current?.focus();
  }, [editing]);
  const cls = `cell-edit${props.bad ? ' cell-bad' : ''}${props.groupStart ? ' group-start' : ''}`;
  const commit = () => {
    setEditing(false);
    if (v !== props.value) props.onSave(v);
  };
  if (editing) {
    return (
      <td className={cls} style={{ minWidth: props.width }}>
        {props.select ? (
          <select
            ref={ref}
            className="cell-input"
            value={v}
            onChange={(e) => {
              setV(e.target.value);
            }}
            onBlur={commit}
            onKeyDown={(e) => e.key === 'Enter' && commit()}
          >
            {props.select.map(([val, label]) => (
              <option key={val} value={val}>
                {label}
              </option>
            ))}
          </select>
        ) : (
          <input
            ref={ref}
            className="cell-input"
            value={v}
            onChange={(e) => setV(e.target.value)}
            onBlur={commit}
            onKeyDown={(e) => {
              if (e.key === 'Enter') commit();
              if (e.key === 'Escape') {
                setV(props.value);
                setEditing(false);
              }
            }}
          />
        )}
      </td>
    );
  }
  const shown = props.select ? (props.select.find(([val]) => val === props.value)?.[1] ?? props.value) : props.value;
  return (
    <td
      className={cls}
      style={{ minWidth: props.width }}
      tabIndex={0}
      onClick={() => {
        setV(props.value);
        setEditing(true);
      }}
      onKeyDown={(e) => {
        if (e.key === 'Enter') {
          setV(props.value);
          setEditing(true);
        }
      }}
    >
      {props.select && props.value === 'auto' ? <span className="faint">자동</span> : shown || (props.placeholder ? <span className="faint">({props.placeholder})</span> : <span className="faint">&nbsp;</span>)}
    </td>
  );
}

function UploadDialog(props: { pid: number; hasRows: boolean; onClose: () => void; onDone: () => void }) {
  const [mode, setMode] = useState<'replace' | 'merge'>(props.hasRows ? 'merge' : 'replace');
  const [file, setFile] = useState<File | null>(null);
  const [result, setResult] = useState<Record<string, any> | null>(null);
  const { busy, run } = useAction();
  const upload = () =>
    run(async () => {
      const r = await api('POST', `/api/projects/${props.pid}/import?mode=${mode}`, undefined, { file: file! });
      setResult(r);
      props.onDone();
    });
  return (
    <Modal
      title="엑셀 배치표 올리기"
      onClose={props.onClose}
      foot={
        result ? (
          <button className="btn primary" onClick={props.onClose}>
            닫기
          </button>
        ) : (
          <>
            <button className="btn" onClick={props.onClose}>
              취소
            </button>
            <button className="btn primary" disabled={!file || busy} onClick={upload}>
              {busy ? '올리는 중…' : '올리기'}
            </button>
          </>
        )
      }
    >
      {result ? (
        <div className="col">
          <div className="notice ok">
            새로 {result.inserted}명 추가 · {result.updated}명 갱신{result.removed ? ` · ${result.removed}명 삭제` : ''}
            {result.emptySeats !== null ? ` · 빈 좌석 ${result.emptySeats}개` : ''}
          </div>
          <div className="small muted">
            ‘{result.sheet}’ 시트 {result.headerRow}행을 머리글로 읽었습니다.
            {result.ignoredHeaders?.length ? ` 읽지 않은 열: ${result.ignoredHeaders.join(', ')}.` : ''}
          </div>
          {result.missingHeaders?.length > 0 && <div className="notice warn">없는 열: {result.missingHeaders.join(', ')}</div>}
          {result.errorCount > 0 ? (
            <div className="notice danger">고쳐야 할 오류가 {result.errorCount}건 있습니다. 배치표 위쪽 ‘계획 전에 확인할 문제’에서 행과 이유를 확인하세요.</div>
          ) : (
            <div className="notice ok">오류가 없습니다{result.warningCount ? ` (경고 ${result.warningCount}건)` : ''}. ‘이동 계획’에서 계획을 만들 수 있습니다.</div>
          )}
        </div>
      ) : (
        <div className="col">
          <input type="file" accept=".xlsx,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" onChange={(e) => setFile(e.target.files?.[0] ?? null)} />
          <label className="check">
            <input type="radio" checked={mode === 'merge'} onChange={() => setMode('merge')} />
            <span>
              <b>사번 기준 갱신</b> — 같은 사번은 고치고 새 사번은 추가합니다. 파일에 없는 직원은 그대로 둡니다.
            </span>
          </label>
          <label className="check">
            <input type="radio" checked={mode === 'replace'} onChange={() => setMode('replace')} />
            <span>
              <b>전체 교체</b> — 파일 내용으로 배치표를 바꿉니다(같은 사번은 개인 안내 링크 유지).
            </span>
          </label>
          <div className="small muted">
            ‘배치표’ 시트(없으면 첫 시트)의 머리글을 찾아 읽습니다. ‘빈좌석’ 시트가 있으면 처음부터 비어 있는 좌석 목록도 함께 바꿉니다.
          </div>
        </div>
      )}
    </Modal>
  );
}

function AddDialog(props: { pid: number; onClose: () => void; onDone: () => void }) {
  const [f, setF] = useState<Record<string, string>>({});
  const { busy, run } = useAction();
  const set = (k: string) => (e: React.ChangeEvent<HTMLInputElement>) => setF({ ...f, [k]: e.target.value });
  const seatInputs = (prefix: 'cur' | 'new') => (
    <div className="row">
      {(['Building', 'Floor', 'Zone', 'Number'] as const).map((s) => (
        <input key={s} className="input grow" style={{ width: 80 }} placeholder={{ Building: '건물', Floor: '층', Zone: '구역', Number: '좌석' }[s]} value={f[prefix + s] ?? ''} onChange={set(prefix + s)} />
      ))}
    </div>
  );
  return (
    <Modal
      title="직원 추가"
      onClose={props.onClose}
      foot={
        <>
          <button className="btn" onClick={props.onClose}>
            취소
          </button>
          <button
            className="btn primary"
            disabled={busy || !f.name}
            onClick={() =>
              run(() => post(`/api/projects/${props.pid}/employees`, f), '추가했습니다.').then((r) => {
                if (r) {
                  props.onDone();
                  props.onClose();
                }
              })
            }
          >
            추가
          </button>
        </>
      }
    >
      <div className="col">
        <div className="row">
          <label className="field grow">
            <span>사번</span>
            <input className="input" value={f.empNo ?? ''} onChange={set('empNo')} />
          </label>
          <label className="field grow">
            <span>이름</span>
            <input className="input" value={f.name ?? ''} onChange={set('name')} />
          </label>
          <label className="field grow">
            <span>부서</span>
            <input className="input" value={f.dept ?? ''} onChange={set('dept')} />
          </label>
        </div>
        <label className="field">
          <span>현재 좌석 (신규 입주면 비움)</span>
          {seatInputs('cur')}
        </label>
        <label className="field">
          <span>새 좌석 (비우기만 하면 비움, 이동 없으면 현재 좌석과 같게)</span>
          {seatInputs('new')}
        </label>
        <label className="field">
          <span>이동 불가 시간</span>
          <input className="input" placeholder="예: 12:00~13:00, 2026-12-12 15:00~16:00" value={f.unavailableText ?? ''} onChange={set('unavailableText')} />
        </label>
        <label className="field">
          <span>지정 이동 시간</span>
          <input className="input" placeholder="예: 10:00~11:00" value={f.mandatoryText ?? ''} onChange={set('mandatoryText')} />
        </label>
      </div>
    </Modal>
  );
}
