/**
 * 포인터로 끌어 놓기. 목록 → 도면, 좌석 → 좌석, 도구 → 도면을 같은 방식으로 처리한다.
 * 놓을 수 있는 요소에는 data-drop="..."를 붙인다. 마우스·터치·펜 모두 동작한다.
 */
import { useSyncExternalStore, type ReactNode } from 'react';

export interface DropInfo {
  target: string | null;
  clientX: number;
  clientY: number;
}

export interface DragSpec {
  payload: unknown;
  label: ReactNode;
  onDrop: (d: DropInfo) => void;
  onCancel?: () => void;
}

export interface DragState {
  spec: DragSpec;
  x: number;
  y: number;
  over: string | null;
}

let state: DragState | null = null;
const subs = new Set<() => void>();
const emit = () => subs.forEach((f) => f());
const subscribe = (f: () => void) => {
  subs.add(f);
  return () => subs.delete(f);
};

function dropAt(x: number, y: number): string | null {
  const el = document.elementFromPoint(x, y);
  return el?.closest('[data-drop]')?.getAttribute('data-drop') ?? null;
}

/** pointerdown에서 부른다. 4px 넘게 움직여야 끌기가 시작되어 클릭은 그대로 동작한다 */
export function beginDrag(e: React.PointerEvent, spec: DragSpec): void {
  if (e.button !== 0) return;
  const sx = e.clientX;
  const sy = e.clientY;
  let active = false;
  const move = (ev: PointerEvent) => {
    if (!active) {
      if (Math.hypot(ev.clientX - sx, ev.clientY - sy) < 4) return;
      active = true;
      document.body.classList.add('dragging');
    }
    ev.preventDefault();
    state = { spec, x: ev.clientX, y: ev.clientY, over: dropAt(ev.clientX, ev.clientY) };
    emit();
  };
  const done = (ev: PointerEvent | null, drop: boolean) => {
    window.removeEventListener('pointermove', move);
    window.removeEventListener('pointerup', up);
    window.removeEventListener('pointercancel', cancel);
    window.removeEventListener('keydown', key);
    document.body.classList.remove('dragging');
    const was = active;
    state = null;
    emit();
    if (!was) return;
    if (drop && ev) spec.onDrop({ target: dropAt(ev.clientX, ev.clientY), clientX: ev.clientX, clientY: ev.clientY });
    else spec.onCancel?.();
  };
  const up = (ev: PointerEvent) => done(ev, true);
  const cancel = () => done(null, false);
  const key = (ev: KeyboardEvent) => ev.key === 'Escape' && done(null, false);
  window.addEventListener('pointermove', move, { passive: false });
  window.addEventListener('pointerup', up);
  window.addEventListener('pointercancel', cancel);
  window.addEventListener('keydown', key);
}

export function useDrag(): DragState | null {
  return useSyncExternalStore(subscribe, () => state);
}

export function DragGhost() {
  const s = useDrag();
  if (!s) return null;
  return (
    <div className="drag-ghost" style={{ left: s.x, top: s.y }}>
      {s.spec.label}
    </div>
  );
}
