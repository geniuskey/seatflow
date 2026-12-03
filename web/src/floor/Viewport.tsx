import { createContext, forwardRef, useCallback, useContext, useEffect, useImperativeHandle, useLayoutEffect, useRef, useState, type ReactNode } from 'react';

/** 화면 좌표 = 도면 좌표 × k + (x, y) */
export interface View {
  x: number;
  y: number;
  k: number;
}

export interface Box {
  x: number;
  y: number;
  w: number;
  h: number;
}

interface ViewCtx {
  view: View;
  toWorld: (clientX: number, clientY: number) => { x: number; y: number };
}

const Ctx = createContext<ViewCtx>({ view: { x: 0, y: 0, k: 1 }, toWorld: (x, y) => ({ x, y }) });
/** 확대 비율이 필요한 요소(손잡이, 미리보기)만 쓴다. 쓰는 요소는 확대·이동마다 다시 그린다 */
export const useView = () => useContext(Ctx);

export interface ViewportHandle {
  fit: (box?: Box) => void;
  centerOn: (x: number, y: number, minK?: number) => void;
  toWorld: (clientX: number, clientY: number) => { x: number; y: number };
  el: () => HTMLDivElement | null;
}

const MIN_K = 0.05;
const MAX_K = 8;

export const Viewport = forwardRef<
  ViewportHandle,
  {
    bounds: Box;
    /** 바뀌면 전체 보기로 맞춘다 */
    fitKey: string;
    children: ReactNode;
    /** 이 포인터 누름은 화면 이동으로 처리 */
    panWhen?: (e: React.PointerEvent) => boolean;
    className?: string;
    dropId?: string;
    onPointerDown?: (e: React.PointerEvent<SVGSVGElement>) => void;
    onPointerOver?: (e: React.PointerEvent<SVGSVGElement>) => void;
    onPointerLeave?: () => void;
    onDoubleClick?: (e: React.MouseEvent<SVGSVGElement>) => void;
    /** 빈 곳을 끌지 않고 눌렀다 뗌 */
    onBackgroundClick?: () => void;
    defs?: ReactNode;
    /** 화면 위에 겹쳐 놓는 HTML (범례, 버튼 등) */
    hud?: ReactNode;
  }
>(function Viewport(props, ref) {
  const wrap = useRef<HTMLDivElement>(null);
  const [view, setView] = useState<View>({ x: 0, y: 0, k: 1 });
  const viewRef = useRef(view);
  viewRef.current = view;
  const boundsRef = useRef(props.bounds);
  boundsRef.current = props.bounds;
  const [panning, setPanning] = useState(false);
  const onBgClick = useRef(props.onBackgroundClick);
  onBgClick.current = props.onBackgroundClick;

  const set = useCallback((v: View) => {
    viewRef.current = v;
    setView(v);
  }, []);

  const toWorld = useCallback((cx: number, cy: number) => {
    const r = wrap.current!.getBoundingClientRect();
    const v = viewRef.current;
    return { x: (cx - r.left - v.x) / v.k, y: (cy - r.top - v.y) / v.k };
  }, []);

  const fit = useCallback(
    (box?: Box) => {
      const el = wrap.current;
      if (!el) return;
      const b = box ?? boundsRef.current;
      const W = el.clientWidth;
      const H = el.clientHeight;
      if (!W || !H || b.w <= 0 || b.h <= 0) return;
      const k = Math.min(MAX_K, Math.max(MIN_K, Math.min(W / b.w, H / b.h) * 0.92));
      set({ k, x: W / 2 - (b.x + b.w / 2) * k, y: H / 2 - (b.y + b.h / 2) * k });
    },
    [set],
  );

  const centerOn = useCallback(
    (x: number, y: number, minK = 1) => {
      const el = wrap.current;
      if (!el) return;
      const k = Math.max(viewRef.current.k, minK);
      set({ k, x: el.clientWidth / 2 - x * k, y: el.clientHeight / 2 - y * k });
    },
    [set],
  );

  useImperativeHandle(ref, () => ({ fit, centerOn, toWorld, el: () => wrap.current }), [fit, centerOn, toWorld]);

  // 처음 크기가 정해지면, 그리고 fitKey가 바뀌면 전체 보기
  const fitted = useRef('');
  useLayoutEffect(() => {
    const el = wrap.current;
    if (!el) return;
    const tryFit = () => {
      if (fitted.current === props.fitKey || !el.clientWidth) return;
      fitted.current = props.fitKey;
      fit();
    };
    tryFit();
    const ro = new ResizeObserver(tryFit);
    ro.observe(el);
    return () => ro.disconnect();
  }, [props.fitKey, fit]);

  // 휠: 커서 위치를 중심으로 확대·축소
  useEffect(() => {
    const el = wrap.current;
    if (!el) return;
    const on = (e: WheelEvent) => {
      e.preventDefault();
      const r = el.getBoundingClientRect();
      const v = viewRef.current;
      if (e.shiftKey && !e.ctrlKey) {
        set({ ...v, x: v.x - (e.deltaY || e.deltaX) });
        return;
      }
      const unit = e.deltaMode === 1 ? 16 : 1;
      const f = Math.exp(-e.deltaY * unit * (e.ctrlKey ? 0.01 : 0.0018));
      const k = Math.min(MAX_K, Math.max(MIN_K, v.k * f));
      const px = e.clientX - r.left;
      const py = e.clientY - r.top;
      set({ k, x: px - ((px - v.x) / v.k) * k, y: py - ((py - v.y) / v.k) * k });
    };
    el.addEventListener('wheel', on, { passive: false });
    return () => el.removeEventListener('wheel', on);
  }, [set]);

  const startPan = (e: React.PointerEvent) => {
    const sx = e.clientX;
    const sy = e.clientY;
    const v0 = viewRef.current;
    const target = e.currentTarget as Element;
    target.setPointerCapture(e.pointerId);
    setPanning(true);
    const move = (ev: PointerEvent) => set({ ...v0, x: v0.x + ev.clientX - sx, y: v0.y + ev.clientY - sy });
    const up = (ev: Event) => {
      const pe = ev as PointerEvent;
      if (ev.type === 'pointerup' && Math.hypot(pe.clientX - sx, pe.clientY - sy) < 3) onBgClick.current?.();
      target.removeEventListener('pointermove', move as EventListener);
      target.removeEventListener('pointerup', up);
      target.removeEventListener('pointercancel', up);
      setPanning(false);
    };
    target.addEventListener('pointermove', move as EventListener);
    target.addEventListener('pointerup', up);
    target.addEventListener('pointercancel', up);
  };

  const zoomBy = (f: number) => {
    const el = wrap.current!;
    const v = viewRef.current;
    const k = Math.min(MAX_K, Math.max(MIN_K, v.k * f));
    const px = el.clientWidth / 2;
    const py = el.clientHeight / 2;
    set({ k, x: px - ((px - v.x) / v.k) * k, y: py - ((py - v.y) / v.k) * k });
  };

  return (
    <Ctx.Provider value={{ view, toWorld }}>
      <div ref={wrap} className={`vp${panning ? ' panning' : ''} ${props.className ?? ''}`} data-drop={props.dropId}>
        <svg
          className="vp-svg"
          onPointerDownCapture={(e) => {
            if (e.button === 1 || props.panWhen?.(e)) {
              e.preventDefault();
              e.stopPropagation();
              startPan(e);
            }
          }}
          onPointerDown={props.onPointerDown}
          onPointerOver={props.onPointerOver}
          onPointerLeave={props.onPointerLeave}
          onDoubleClick={props.onDoubleClick}
        >
          {props.defs && <defs>{props.defs}</defs>}
          <g transform={`translate(${view.x},${view.y}) scale(${view.k})`}>{props.children}</g>
        </svg>
        {props.hud}
        <div className="vp-zoom">
          <button type="button" className="btn sm" onClick={() => zoomBy(1.25)} title="확대">
            +
          </button>
          <button type="button" className="btn sm" onClick={() => zoomBy(0.8)} title="축소">
            −
          </button>
          <button type="button" className="btn sm" onClick={() => fit()} title="전체 보기">
            ⤢
          </button>
          <span className="small muted num">{Math.round(view.k * 100)}%</span>
        </div>
      </div>
    </Ctx.Provider>
  );
});
