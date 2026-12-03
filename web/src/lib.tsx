import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from 'react';
import { ApiError, get } from './api.ts';
import { STATUS_LABEL } from '../../shared/timeline.ts';
import type { LiveStatus } from '../../shared/types.ts';

// ---- 라우터
export function usePath(): string {
  const [path, setPath] = useState(location.pathname);
  useEffect(() => {
    const on = () => setPath(location.pathname);
    window.addEventListener('popstate', on);
    window.addEventListener('seatflow:navigate', on);
    return () => {
      window.removeEventListener('popstate', on);
      window.removeEventListener('seatflow:navigate', on);
    };
  }, []);
  return path;
}

export function navigate(to: string, replace = false): void {
  if (to === location.pathname + location.search) return;
  if (replace) history.replaceState(null, '', to);
  else history.pushState(null, '', to);
  window.dispatchEvent(new Event('seatflow:navigate'));
  window.scrollTo(0, 0);
}

export function Link(props: { to: string; className?: string; children: ReactNode; title?: string }) {
  return (
    <a
      href={props.to}
      className={props.className}
      title={props.title}
      onClick={(e) => {
        if (e.metaKey || e.ctrlKey || e.shiftKey || e.button !== 0) return;
        e.preventDefault();
        navigate(props.to);
      }}
    >
      {props.children}
    </a>
  );
}

export function useQueryParam(name: string): [string, (v: string) => void] {
  const [v, setV] = useState(() => new URLSearchParams(location.search).get(name) ?? '');
  const set = useCallback(
    (nv: string) => {
      const sp = new URLSearchParams(location.search);
      if (nv) sp.set(name, nv);
      else sp.delete(name);
      const q = sp.toString();
      history.replaceState(null, '', location.pathname + (q ? `?${q}` : ''));
      setV(nv);
    },
    [name],
  );
  return [v, set];
}

// ---- 데이터 불러오기
export function useApi<T>(path: string | null) {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<ApiError | null>(null);
  const [loading, setLoading] = useState(false);
  const seq = useRef(0);
  const load = useCallback(async () => {
    if (!path) return;
    const my = ++seq.current;
    setLoading(true);
    try {
      const d = await get<T>(path);
      if (my === seq.current) {
        setData(d);
        setError(null);
      }
    } catch (e) {
      if (my === seq.current) setError(e as ApiError);
    } finally {
      if (my === seq.current) setLoading(false);
    }
  }, [path]);
  useEffect(() => {
    setData(null);
    void load();
  }, [load]);
  return { data, error, loading, reload: load, setData };
}

/** 서버 이벤트를 받으면 onChange 호출 (여러 번 오면 묶어서) */
export function useEvents(url: string | null, onChange: (type: string) => void): void {
  const cb = useRef(onChange);
  cb.current = onChange;
  useEffect(() => {
    if (!url) return;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const types = new Set<string>();
    const es = new EventSource(url);
    es.addEventListener('change', (ev) => {
      try {
        types.add(JSON.parse((ev as MessageEvent).data).type);
      } catch {
        types.add('data');
      }
      if (timer) return;
      timer = setTimeout(() => {
        timer = null;
        for (const t of types) cb.current(t);
        types.clear();
      }, 400);
    });
    return () => {
      es.close();
      if (timer) clearTimeout(timer);
    };
  }, [url]);
}

export function useInterval(fn: () => void, ms: number): void {
  const cb = useRef(fn);
  cb.current = fn;
  useEffect(() => {
    const t = setInterval(() => cb.current(), ms);
    return () => clearInterval(t);
  }, [ms]);
}

/** 서버 기준 현재 시각(리허설 가상 시각 포함)을 매초 갱신 */
export function useServerNow(serverNow: number | null | undefined): number {
  const [base, setBase] = useState<{ server: number; local: number } | null>(null);
  const [, tick] = useState(0);
  useEffect(() => {
    if (serverNow) setBase({ server: serverNow, local: Date.now() });
  }, [serverNow]);
  useInterval(() => tick((x) => x + 1), 1000);
  return base ? base.server + (Date.now() - base.local) : Date.now();
}

// ---- 토스트
interface Toast {
  id: number;
  msg: string;
  kind: 'info' | 'error';
}
const ToastCtx = createContext<(msg: string, kind?: 'info' | 'error') => void>(() => {});
export function ToastProvider({ children }: { children: ReactNode }) {
  const [list, setList] = useState<Toast[]>([]);
  const push = useCallback((msg: string, kind: 'info' | 'error' = 'info') => {
    const id = Math.random();
    setList((l) => [...l.slice(-3), { id, msg, kind }]);
    setTimeout(() => setList((l) => l.filter((t) => t.id !== id)), kind === 'error' ? 6000 : 3000);
  }, []);
  return (
    <ToastCtx.Provider value={push}>
      {children}
      <div className="toasts" role="status" aria-live="polite">
        {list.map((t) => (
          <div key={t.id} className={`toast ${t.kind}`}>
            {t.msg}
          </div>
        ))}
      </div>
    </ToastCtx.Provider>
  );
}
export const useToast = () => useContext(ToastCtx);

/** 비동기 작업 실행 + 오류 토스트 */
export function useAction() {
  const toast = useToast();
  const [busy, setBusy] = useState(false);
  const run = useCallback(
    async <T,>(fn: () => Promise<T>, ok?: string): Promise<T | undefined> => {
      setBusy(true);
      try {
        const out = await fn();
        if (ok) toast(ok);
        return out;
      } catch (e) {
        toast((e as Error).message, 'error');
        return undefined;
      } finally {
        setBusy(false);
      }
    },
    [toast],
  );
  return { busy, run };
}

// ---- 공용 컴포넌트
export function Modal(props: { title: ReactNode; onClose: () => void; children: ReactNode; foot?: ReactNode; wide?: boolean }) {
  useEffect(() => {
    const on = (e: KeyboardEvent) => e.key === 'Escape' && props.onClose();
    window.addEventListener('keydown', on);
    return () => window.removeEventListener('keydown', on);
  }, [props.onClose]);
  return (
    <div className="backdrop" onMouseDown={(e) => e.target === e.currentTarget && props.onClose()}>
      <div className={`modal${props.wide ? ' wide' : ''}`} role="dialog" aria-modal="true">
        <div className="modal-head">
          <h2>{props.title}</h2>
        </div>
        <div className="modal-body">{props.children}</div>
        {props.foot && <div className="modal-foot">{props.foot}</div>}
      </div>
    </div>
  );
}

export function StatusBadge({ status }: { status: LiveStatus }) {
  return (
    <span className={`badge ${status}`}>
      <span className="dot" />
      {STATUS_LABEL[status]}
    </span>
  );
}

export function Stat(props: { label: ReactNode; value: ReactNode; hint?: ReactNode; tone?: string; on?: boolean; onClick?: () => void }) {
  const cls = `stat${props.tone ? ` ${props.tone}` : ''}${props.on ? ' on' : ''}`;
  const inner = (
    <>
      <div className="label">{props.label}</div>
      <div className="value">{props.value}</div>
      {props.hint && <div className="hint">{props.hint}</div>}
    </>
  );
  return props.onClick ? (
    <button type="button" className={cls} onClick={props.onClick}>
      {inner}
    </button>
  ) : (
    <div className={cls}>{inner}</div>
  );
}

export function Meter({ used, cap }: { used: number; cap: number }) {
  const pct = cap > 0 ? Math.min(100, (used / cap) * 100) : used > 0 ? 100 : 0;
  return (
    <div className={`meter${used > cap ? ' over' : used === cap && cap > 0 ? ' full' : ''}`} title={`${used} / ${cap}`}>
      <i style={{ width: `${pct}%` }} />
    </div>
  );
}

export function Empty({ children }: { children: ReactNode }) {
  return <div className="empty">{children}</div>;
}

export function ErrorBox({ error }: { error: Error | null }) {
  if (!error) return null;
  return <div className="notice danger">{error.message}</div>;
}

export function Spinner() {
  return <span className="spin" aria-label="불러오는 중" />;
}

export function confirmDialog(msg: string): boolean {
  return window.confirm(msg);
}

export function pluralKo(n: number, unit = '명'): string {
  return `${n.toLocaleString('ko-KR')}${unit}`;
}
