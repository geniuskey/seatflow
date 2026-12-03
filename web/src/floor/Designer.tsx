/**
 * 층 도면 설계: 구역(A·B·C·D…)을 놓고, 구역 안에 좌석과 좌석 묶음을 끌어다 놓는다.
 * 배경에 건물 도면 이미지를 깔고 그 위에 좌석을 맞춰 그릴 수 있다.
 */
import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { api, ApiError } from '../api.ts';
import { confirmDialog, useAction, useToast } from '../lib.tsx';
import {
  blockSeats,
  docIssues,
  GRID,
  nextSeatNumbers,
  nextZoneName,
  readingOrder,
  SEAT_H,
  SEAT_W,
  seatBox,
  snap,
  uid,
  ZONE_COLORS,
  type FloorPlan,
  type FloorPlanDoc,
  type FpRoom,
  type FpSeat,
  type FpZone,
} from '../../../shared/floorplan.ts';
import { normKey, seatKey } from '../../../shared/seats.ts';
import { beginDrag, useDrag } from './drag.tsx';
import { RoomShape, SeatGlyph, ZoneFrame } from './shapes.tsx';
import { useView, Viewport, type Box, type ViewportHandle } from './Viewport.tsx';

type PaletteItem = { kind: 'zone' } | { kind: 'seats'; rows: number; cols: number; back: boolean } | { kind: 'room'; name: string };
type ElType = 'zone' | 'seat' | 'room' | 'bg';
type Handle = 'nw' | 'n' | 'ne' | 'e' | 'se' | 's' | 'sw' | 'w';

const ROOM_NAMES = ['회의실', '창고', '탕비실', '엘리베이터', '계단', '화장실', '출입구', '복도'];
const PRESETS: { label: string; rows: number; cols: number; back: boolean }[] = [
  { label: '1석', rows: 1, cols: 1, back: false },
  { label: '1×4 한 줄', rows: 1, cols: 4, back: false },
  { label: '2×2 마주 보기', rows: 2, cols: 2, back: true },
  { label: '2×3 마주 보기', rows: 2, cols: 3, back: true },
  { label: '2×4 마주 보기', rows: 2, cols: 4, back: true },
  { label: '2×6 마주 보기', rows: 2, cols: 6, back: true },
];

function itemSize(it: PaletteItem): { w: number; h: number } {
  if (it.kind === 'zone') return { w: 360, h: 240 };
  if (it.kind === 'room') return { w: 120, h: 80 };
  const b = blockSeats(it.rows, it.cols, it.back);
  return { w: Math.max(...b.map((s) => s.x)) + SEAT_W, h: Math.max(...b.map((s) => s.y)) + SEAT_H };
}

function zoneAt(doc: FloorPlanDoc, x: number, y: number): FpZone | null {
  let best: FpZone | null = null;
  for (const z of doc.zones)
    if (x >= z.x && x <= z.x + z.w && y >= z.y && y <= z.y + z.h && (!best || z.w * z.h < best.w * best.h)) best = z;
  return best;
}

function contentBox(doc: FloorPlanDoc): Box {
  const xs: number[] = [0, doc.width];
  const ys: number[] = [0, doc.height];
  for (const z of doc.zones) xs.push(z.x, z.x + z.w), ys.push(z.y, z.y + z.h);
  for (const r of doc.rooms) xs.push(r.x, r.x + r.w), ys.push(r.y, r.y + r.h);
  if (doc.background) xs.push(doc.background.x, doc.background.x + doc.background.w), ys.push(doc.background.y, doc.background.y + doc.background.h);
  const x = Math.min(...xs);
  const y = Math.min(...ys);
  return { x, y, w: Math.max(...xs) - x, h: Math.max(...ys) - y };
}

/** 좌석이 구역 밖으로 나가면 그 구역을 넓힌다 (좌석은 제자리) */
function fitZones(d: FloorPlanDoc, zoneIds: Set<string>): FloorPlanDoc {
  const pad = 10;
  let changed = false;
  const shift = new Map<string, { dx: number; dy: number }>();
  const zones = d.zones.map((z) => {
    if (!zoneIds.has(z.id)) return z;
    const boxes = d.seats.filter((s) => s.zoneId === z.id).map(seatBox);
    if (!boxes.length) return z;
    const x1 = Math.min(0, ...boxes.map((b) => b.x - pad));
    const y1 = Math.min(0, ...boxes.map((b) => b.y - pad - 6));
    const x2 = Math.max(z.w, ...boxes.map((b) => b.x + b.w + pad));
    const y2 = Math.max(z.h, ...boxes.map((b) => b.y + b.h + pad + 6));
    if (x1 === 0 && y1 === 0 && x2 === z.w && y2 === z.h) return z;
    changed = true;
    const dx = Math.floor(x1 / GRID) * GRID;
    const dy = Math.floor(y1 / GRID) * GRID;
    shift.set(z.id, { dx, dy });
    return { ...z, x: z.x + dx, y: z.y + dy, w: Math.ceil((x2 - dx) / GRID) * GRID, h: Math.ceil((y2 - dy) / GRID) * GRID };
  });
  if (!changed) return d;
  const seats = d.seats.map((s) => {
    const m = shift.get(s.zoneId);
    return m && (m.dx || m.dy) ? { ...s, x: s.x - m.dx, y: s.y - m.dy } : s;
  });
  return { ...d, zones, seats };
}

/** 내용이 도면 틀을 넘으면 틀을 넓힌다 */
function grow(d: FloorPlanDoc): FloorPlanDoc {
  let w = d.width;
  let h = d.height;
  const zones = new Map(d.zones.map((z) => [z.id, z]));
  for (const z of d.zones) (w = Math.max(w, z.x + z.w + 40)), (h = Math.max(h, z.y + z.h + 40));
  for (const r of d.rooms) (w = Math.max(w, r.x + r.w + 40)), (h = Math.max(h, r.y + r.h + 40));
  for (const s of d.seats) {
    const z = zones.get(s.zoneId);
    if (z) (w = Math.max(w, z.x + s.x + s.w + 40)), (h = Math.max(h, z.y + s.y + s.h + 40));
  }
  w = Math.ceil(w / GRID) * GRID;
  h = Math.ceil(h / GRID) * GRID;
  return w === d.width && h === d.height ? d : { ...d, width: w, height: h };
}

function readDataUrl(f: File): Promise<string> {
  return new Promise((res, rej) => {
    const r = new FileReader();
    r.onload = () => res(String(r.result));
    r.onerror = () => rej(r.error);
    r.readAsDataURL(f);
  });
}

export interface SeatUse {
  cur: string[];
  next: string[];
}

export function Designer(props: {
  fp: FloorPlan;
  usage: Map<string, SeatUse>;
  onSaved: (fp: FloorPlan, renamed: number) => void;
  onDirtyChange: (dirty: boolean) => void;
}) {
  const { fp } = props;
  const toast = useToast();
  const { busy, run } = useAction();
  const vp = useRef<ViewportHandle>(null);
  const [doc, setDoc] = useState<FloorPlanDoc>(fp.doc);
  const docRef = useRef(doc);
  const [meta, setMeta] = useState({ building: fp.building, floor: fp.floor });
  const [baseRev, setBaseRev] = useState(fp.rev);
  const [bgRev, setBgRev] = useState(fp.bgRev);
  const [dirty, setDirty] = useState(false);
  const [stale, setStale] = useState(false);
  const [sel, setSel] = useState<string[]>([]);
  const [snapOn, setSnapOn] = useState(true);
  const [hand, setHand] = useState(false);
  const [bgEdit, setBgEdit] = useState(false);
  const [marquee, setMarquee] = useState<Box | null>(null);
  const [, setHist] = useState(0);
  const past = useRef<FloorPlanDoc[]>([]);
  const future = useRef<FloorPlanDoc[]>([]);
  const space = useRef(false);
  const fileInput = useRef<HTMLInputElement>(null);

  const markDirty = (d: boolean) => {
    setDirty(d);
    props.onDirtyChange(d);
  };
  const live = (n: FloorPlanDoc) => {
    docRef.current = n;
    setDoc(n);
  };
  const commit = (n: FloorPlanDoc, from: FloorPlanDoc = docRef.current) => {
    if (n === from) return;
    past.current.push(from);
    if (past.current.length > 200) past.current.shift();
    future.current = [];
    live(n);
    markDirty(true);
    setHist((x) => x + 1);
  };
  const reset = (f: FloorPlan) => {
    live(f.doc);
    setMeta({ building: f.building, floor: f.floor });
    setBaseRev(f.rev);
    setBgRev(f.bgRev);
    past.current = [];
    future.current = [];
    setSel([]);
    setStale(false);
    markDirty(false);
  };

  // 다른 층으로 바꾸거나, 다른 곳에서 고친 도면이 오면
  const lastId = useRef(fp.id);
  useEffect(() => {
    if (fp.id !== lastId.current) {
      lastId.current = fp.id;
      reset(fp);
      return;
    }
    if (fp.rev !== baseRev) {
      if (!dirty) reset(fp);
      else setStale(true);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [fp.id, fp.rev]);

  useEffect(() => {
    if (!dirty) return;
    const on = (e: BeforeUnloadEvent) => e.preventDefault();
    window.addEventListener('beforeunload', on);
    return () => window.removeEventListener('beforeunload', on);
  }, [dirty]);

  const zoneById = useMemo(() => new Map(doc.zones.map((z) => [z.id, z])), [doc.zones]);
  const selSet = useMemo(() => new Set(sel), [sel]);
  const typeOf = useCallback(
    (id: string): ElType | null => (id === 'bg' ? 'bg' : zoneById.has(id) ? 'zone' : doc.seats.some((s) => s.id === id) ? 'seat' : doc.rooms.some((r) => r.id === id) ? 'room' : null),
    [zoneById, doc.seats, doc.rooms],
  );
  const issues = useMemo(() => docIssues(doc), [doc]);
  const issueIds = useMemo(() => new Set(issues.flatMap((i) => i.ids)), [issues]);
  const seatName = (s: FpSeat) => seatKey({ building: meta.building, floor: meta.floor, zone: zoneById.get(s.zoneId)?.name ?? '', number: s.number });

  // ---- 편집 동작
  const undo = () => {
    const prev = past.current.pop();
    if (!prev) return;
    future.current.push(docRef.current);
    live(prev);
    markDirty(true);
    setHist((x) => x + 1);
  };
  const redo = () => {
    const next = future.current.pop();
    if (!next) return;
    past.current.push(docRef.current);
    live(next);
    markDirty(true);
    setHist((x) => x + 1);
  };

  const usedNames = (ids: Set<string>) => {
    const d = docRef.current;
    const names = new Set<string>();
    for (const s of d.seats) {
      if (!ids.has(s.id) && !ids.has(s.zoneId)) continue;
      const u = props.usage.get(seatName(s));
      u?.cur.forEach((n) => names.add(n));
      u?.next.forEach((n) => names.add(n));
    }
    return [...names];
  };

  const remove = (ids: Set<string>) => {
    if (!ids.size) return;
    const names = usedNames(ids);
    if (names.length && !confirmDialog(`이 좌석을 배치표에서 쓰는 직원이 ${names.length}명 있습니다 (${names.slice(0, 5).join(', ')}${names.length > 5 ? ' 등' : ''}).\n지우면 배치표의 좌석은 그대로 남고 '도면에 없는 좌석'으로 표시됩니다. 지울까요?`))
      return;
    const d = docRef.current;
    commit({
      ...d,
      zones: d.zones.filter((z) => !ids.has(z.id)),
      seats: d.seats.filter((s) => !ids.has(s.id) && !ids.has(s.zoneId)),
      rooms: d.rooms.filter((r) => !ids.has(r.id)),
    });
    setSel([]);
  };

  const duplicate = () => {
    const d = docRef.current;
    const ids = new Set(sel);
    const zones: FpZone[] = [];
    const seats: FpSeat[] = [];
    const rooms: FpRoom[] = [];
    const newSel: string[] = [];
    const work: FloorPlanDoc = { ...d, zones: [...d.zones], seats: [...d.seats] };
    for (const z of d.zones) {
      if (!ids.has(z.id)) continue;
      const nz = { ...z, id: uid('z'), name: nextZoneName(work), x: z.x + z.w + GRID * 4 };
      work.zones.push(nz);
      zones.push(nz);
      newSel.push(nz.id);
      for (const s of d.seats) if (s.zoneId === z.id) seats.push({ ...s, id: uid('s'), zoneId: nz.id });
    }
    const loose = d.seats.filter((s) => ids.has(s.id) && !ids.has(s.zoneId));
    const byZone = new Map<string, FpSeat[]>();
    for (const s of loose) byZone.set(s.zoneId, [...(byZone.get(s.zoneId) ?? []), s]);
    for (const [zid, list] of byZone) {
      const boxes = list.map(seatBox);
      const dy = Math.max(...boxes.map((b) => b.y + b.h)) - Math.min(...boxes.map((b) => b.y)) + GRID * 3;
      const nums = nextSeatNumbers({ ...work, seats: [...work.seats, ...seats] }, zid, list.length);
      readingOrder(list, (s) => seatBox(s)).forEach((s, i) => {
        const ns = { ...s, id: uid('s'), y: s.y + dy, number: nums[i] };
        seats.push(ns);
        newSel.push(ns.id);
      });
    }
    for (const r of d.rooms)
      if (ids.has(r.id)) {
        const nr = { ...r, id: uid('r'), x: r.x + r.w + GRID * 2 };
        rooms.push(nr);
        newSel.push(nr.id);
      }
    if (!newSel.length) return;
    commit(grow({ ...d, zones: [...d.zones, ...zones], seats: [...d.seats, ...seats], rooms: [...d.rooms, ...rooms] }));
    setSel(newSel);
  };

  const nudge = (dx: number, dy: number) => {
    const d = docRef.current;
    const ids = new Set(sel);
    if (!ids.size) return;
    commit({
      ...d,
      zones: d.zones.map((z) => (ids.has(z.id) ? { ...z, x: z.x + dx, y: z.y + dy } : z)),
      seats: d.seats.map((s) => (ids.has(s.id) && !ids.has(s.zoneId) ? { ...s, x: s.x + dx, y: s.y + dy } : s)),
      rooms: d.rooms.map((r) => (ids.has(r.id) ? { ...r, x: r.x + dx, y: r.y + dy } : r)),
      background: ids.has('bg') && d.background ? { ...d.background, x: d.background.x + dx, y: d.background.y + dy } : d.background,
    });
  };

  /** 좌석 하나는 제자리에서, 여러 개는 묶음째로 돌린다 */
  const rotate = (deg: number) => {
    const d = docRef.current;
    const ids = new Set(sel);
    const list = d.seats.filter((s) => ids.has(s.id));
    if (!list.length) return;
    const zones = new Map(d.zones.map((z) => [z.id, z]));
    const centers = new Map(
      list.map((s) => {
        const z = zones.get(s.zoneId)!;
        return [s.id, { x: z.x + s.x + s.w / 2, y: z.y + s.y + s.h / 2 }];
      }),
    );
    const cs = [...centers.values()];
    const gx = snap((Math.min(...cs.map((c) => c.x)) + Math.max(...cs.map((c) => c.x))) / 2, snapOn);
    const gy = snap((Math.min(...cs.map((c) => c.y)) + Math.max(...cs.map((c) => c.y))) / 2, snapOn);
    const cw = deg > 0;
    const rotated: FloorPlanDoc = {
      ...d,
      seats: d.seats.map((s) => {
        if (!ids.has(s.id)) return s;
        const rot = (((s.rot + deg) % 360) + 360) % 360;
        if (list.length === 1) return { ...s, rot };
        const c = centers.get(s.id)!;
        const z = zones.get(s.zoneId)!;
        const nx = cw ? gx - (c.y - gy) : gx + (c.y - gy);
        const ny = cw ? gy + (c.x - gx) : gy - (c.x - gx);
        return { ...s, rot, x: Math.round(nx - s.w / 2 - z.x), y: Math.round(ny - s.h / 2 - z.y) };
      }),
    };
    commit(grow(fitZones(rotated, new Set(list.map((s) => s.zoneId)))));
  };

  const save = async () => {
    const sent = docRef.current;
    const r = await run(async () => {
      try {
        return await api<{ floorplan: FloorPlan; renamed: number }>('PUT', `/api/floorplans/${fp.id}`, { ...meta, doc: sent, baseRev });
      } catch (e) {
        if (e instanceof ApiError && e.data.code === 'STALE_LAYOUT') setStale(true);
        throw e;
      }
    });
    if (!r) return;
    setBaseRev(r.floorplan.rev);
    setMeta({ building: r.floorplan.building, floor: r.floorplan.floor });
    if (docRef.current === sent) {
      live(r.floorplan.doc);
      markDirty(false);
    }
    setStale(false);
    props.onSaved(r.floorplan, r.renamed);
    toast(r.renamed ? `저장했습니다. 바뀐 좌석 이름을 배치표 ${r.renamed}명에게 반영했습니다.` : '도면을 저장했습니다.');
  };

  const uploadBg = async (f: File) => {
    if (f.size > 20 * 1024 * 1024) return toast('이미지는 20MB까지 올릴 수 있습니다.', 'error');
    let w = 0;
    let h = 0;
    try {
      const img = new Image();
      img.src = await readDataUrl(f);
      await img.decode();
      w = img.naturalWidth;
      h = img.naturalHeight;
    } catch {
      // 크기를 모르면 서버가 지금 도면 크기로 놓는다
    }
    const r = await run(() => api<{ floorplan: FloorPlan }>('PUT', `/api/floorplans/${fp.id}/background?w=${w}&h=${h}`, undefined, { file: f }), '배경 도면을 올렸습니다. 투명도와 크기를 맞추세요.');
    if (!r) return;
    applyServerBg(r.floorplan);
  };
  const removeBg = async () => {
    if (!confirmDialog('배경 도면을 지울까요?')) return;
    const r = await run(() => api<{ floorplan: FloorPlan }>('DELETE', `/api/floorplans/${fp.id}/background`));
    if (r) applyServerBg(r.floorplan);
  };
  const applyServerBg = (f: FloorPlan) => {
    setBaseRev(f.rev);
    setBgRev(f.bgRev);
    if (!dirty) live(f.doc);
    else live({ ...docRef.current, background: f.doc.background, height: Math.max(docRef.current.height, f.doc.height) });
    props.onSaved(f, 0);
  };

  // ---- 키보드
  useEffect(() => {
    const down = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement;
      if (t.closest('input, textarea, select, [contenteditable]')) return;
      const mod = e.metaKey || e.ctrlKey;
      if (e.key === ' ') {
        space.current = true;
        e.preventDefault();
        return;
      }
      if (mod && e.key.toLowerCase() === 'z') {
        e.preventDefault();
        if (e.shiftKey) redo();
        else undo();
      } else if (mod && e.key.toLowerCase() === 'y') {
        e.preventDefault();
        redo();
      } else if (mod && e.key.toLowerCase() === 's') {
        e.preventDefault();
        void save();
      } else if (mod && e.key.toLowerCase() === 'd') {
        e.preventDefault();
        duplicate();
      } else if (mod && e.key.toLowerCase() === 'a') {
        e.preventDefault();
        setSel(docRef.current.seats.map((s) => s.id));
      } else if (e.key === 'Delete' || e.key === 'Backspace') {
        e.preventDefault();
        remove(new Set(sel.filter((id) => id !== 'bg')));
      } else if (e.key === 'Escape') setSel([]);
      else if (e.key.toLowerCase() === 'r' && !mod) rotate(e.shiftKey ? -90 : 90);
      else if (e.key.startsWith('Arrow')) {
        e.preventDefault();
        const step = e.altKey ? 1 : e.shiftKey ? GRID * 5 : GRID;
        const [dx, dy] = { ArrowLeft: [-step, 0], ArrowRight: [step, 0], ArrowUp: [0, -step], ArrowDown: [0, step] }[e.key] ?? [0, 0];
        nudge(dx, dy);
      }
    };
    const up = (e: KeyboardEvent) => {
      if (e.key === ' ') space.current = false;
    };
    window.addEventListener('keydown', down);
    window.addEventListener('keyup', up);
    return () => {
      window.removeEventListener('keydown', down);
      window.removeEventListener('keyup', up);
    };
  });

  // ---- 도면 위 포인터: 선택, 옮기기, 크기 바꾸기, 범위 선택
  const onPointerDown = (e: React.PointerEvent<SVGSVGElement>) => {
    if (e.button !== 0) return;
    const svg = e.currentTarget;
    const w0 = vp.current!.toWorld(e.clientX, e.clientY);
    const target = e.target as Element;
    const handle = target.closest('[data-handle]')?.getAttribute('data-handle') as Handle | null;
    const hit = target.closest('[data-id]');
    const id = hit?.getAttribute('data-id') ?? null;
    const start = docRef.current;
    let moved = false;
    const track = (onMove: (x: number, y: number, ev: PointerEvent) => void, onUp: () => void) => {
      svg.setPointerCapture(e.pointerId);
      const move = (ev: PointerEvent) => {
        const w = vp.current!.toWorld(ev.clientX, ev.clientY);
        if (!moved && Math.hypot(w.x - w0.x, w.y - w0.y) * 1 < 2) return;
        moved = true;
        onMove(w.x - w0.x, w.y - w0.y, ev);
      };
      const up = () => {
        svg.removeEventListener('pointermove', move);
        svg.removeEventListener('pointerup', up);
        svg.removeEventListener('pointercancel', up);
        onUp();
      };
      svg.addEventListener('pointermove', move);
      svg.addEventListener('pointerup', up);
      svg.addEventListener('pointercancel', up);
    };

    if (handle && sel.length === 1) {
      const sid = sel[0];
      const z = start.zones.find((x) => x.id === sid);
      const r = start.rooms.find((x) => x.id === sid);
      const bg = sid === 'bg' ? start.background : null;
      const o = z ?? r ?? bg;
      if (!o) return;
      const ratio = o.h / o.w;
      track(
        (dx, dy) => {
          let x1 = o.x;
          let y1 = o.y;
          let x2 = o.x + o.w;
          let y2 = o.y + o.h;
          if (handle.includes('w')) x1 = snap(o.x + dx, snapOn);
          if (handle.includes('e')) x2 = snap(o.x + o.w + dx, snapOn);
          if (handle.includes('n')) y1 = snap(o.y + dy, snapOn);
          if (handle.includes('s')) y2 = snap(o.y + o.h + dy, snapOn);
          const min = 30;
          if (x2 - x1 < min) handle.includes('w') ? (x1 = x2 - min) : (x2 = x1 + min);
          if (y2 - y1 < min) handle.includes('n') ? (y1 = y2 - min) : (y2 = y1 + min);
          if (bg) {
            // 배경은 가로세로 비율 유지
            const w = x2 - x1;
            const h = w * ratio;
            if (handle.includes('n')) y1 = y2 - h;
            else y2 = y1 + h;
          }
          const box = { x: x1, y: y1, w: x2 - x1, h: y2 - y1 };
          if (z) {
            // 왼쪽·위 모서리를 옮겨도 좌석은 제자리에
            const ddx = box.x - z.x;
            const ddy = box.y - z.y;
            live({
              ...start,
              zones: start.zones.map((q) => (q.id === z.id ? { ...q, ...box } : q)),
              seats: ddx || ddy ? start.seats.map((s) => (s.zoneId === z.id ? { ...s, x: s.x - ddx, y: s.y - ddy } : s)) : start.seats,
            });
          } else if (r) live({ ...start, rooms: start.rooms.map((q) => (q.id === r.id ? { ...q, ...box } : q)) });
          else if (bg) live({ ...start, background: { ...bg, ...box } });
        },
        () => moved && commit(grow(docRef.current), start),
      );
      return;
    }

    if (id && (id !== 'bg' || bgEdit)) {
      let ids = sel;
      if (e.shiftKey) {
        ids = selSet.has(id) ? sel.filter((x) => x !== id) : [...sel, id];
        setSel(ids);
      } else if (!selSet.has(id)) {
        ids = [id];
        setSel(ids);
      }
      const idSet = new Set(ids);
      if (!idSet.has(id)) return;
      // 구역과 그 구역의 좌석을 함께 골랐으면 구역만 옮긴다
      const anchor = start.zones.find((z) => z.id === id) ?? start.rooms.find((r) => r.id === id) ?? (id === 'bg' ? start.background : null);
      const anchorSeat = start.seats.find((s) => s.id === id);
      const ax = anchor ? anchor.x : anchorSeat ? anchorSeat.x : 0;
      const ay = anchor ? anchor.y : anchorSeat ? anchorSeat.y : 0;
      track(
        (dx, dy) => {
          const ddx = snap(ax + dx, snapOn) - ax;
          const ddy = snap(ay + dy, snapOn) - ay;
          live({
            ...start,
            zones: start.zones.map((z) => (idSet.has(z.id) ? { ...z, x: z.x + ddx, y: z.y + ddy } : z)),
            seats: start.seats.map((s) => (idSet.has(s.id) && !idSet.has(s.zoneId) ? { ...s, x: s.x + ddx, y: s.y + ddy } : s)),
            rooms: start.rooms.map((r) => (idSet.has(r.id) ? { ...r, x: r.x + ddx, y: r.y + ddy } : r)),
            background: idSet.has('bg') && start.background ? { ...start.background, x: start.background.x + ddx, y: start.background.y + ddy } : start.background,
          });
        },
        () => {
          if (!moved) {
            if (!e.shiftKey && ids.length > 1) setSel([id]);
            return;
          }
          commit(grow(reparent(docRef.current, idSet)), start);
        },
      );
      return;
    }

    // 빈 곳: 범위 선택
    if (!e.shiftKey) setSel([]);
    const base = e.shiftKey ? sel : [];
    track(
      (dx, dy) => setMarquee({ x: Math.min(w0.x, w0.x + dx), y: Math.min(w0.y, w0.y + dy), w: Math.abs(dx), h: Math.abs(dy) }),
      () => {
        setMarquee((m) => {
          if (m) {
            const d = docRef.current;
            const inside = (b: Box) => b.x < m.x + m.w && b.x + b.w > m.x && b.y < m.y + m.h && b.y + b.h > m.y;
            const contained = (b: Box) => b.x >= m.x && b.y >= m.y && b.x + b.w <= m.x + m.w && b.y + b.h <= m.y + m.h;
            let ids = d.seats
              .filter((s) => {
                const z = d.zones.find((q) => q.id === s.zoneId);
                if (!z) return false;
                const b = seatBox(s);
                return inside({ ...b, x: b.x + z.x, y: b.y + z.y });
              })
              .map((s) => s.id);
            if (!ids.length) ids = [...d.zones.filter(contained), ...d.rooms.filter(contained)].map((x) => x.id);
            setSel([...new Set([...base, ...ids])]);
          }
          return null;
        });
      },
    );
  };

  /** 옮긴 좌석이 다른 구역 안에 놓이면 그 구역 좌석으로. 번호가 겹치면 새 번호 */
  const reparent = (d: FloorPlanDoc, ids: Set<string>): FloorPlanDoc => {
    const zones = new Map(d.zones.map((z) => [z.id, z]));
    let changed = false;
    const seats = [...d.seats];
    seats.forEach((s, i) => {
      if (!ids.has(s.id) || ids.has(s.zoneId)) return;
      const z = zones.get(s.zoneId);
      if (!z) return;
      const b = seatBox(s);
      const cx = z.x + b.x + b.w / 2;
      const cy = z.y + b.y + b.h / 2;
      const nz = zoneAt(d, cx, cy);
      if (!nz || nz.id === z.id) return;
      changed = true;
      const taken = seats.some((o) => o.zoneId === nz.id && o.id !== s.id && normKey(o.number) === normKey(s.number));
      const number = taken ? nextSeatNumbers({ ...d, seats }, nz.id)[0] : s.number;
      seats[i] = { ...s, zoneId: nz.id, x: s.x + z.x - nz.x, y: s.y + z.y - nz.y, number };
    });
    return changed ? { ...d, seats } : d;
  };

  // ---- 도구 놓기
  const place = (it: PaletteItem, wx: number, wy: number) => {
    const d = docRef.current;
    const size = itemSize(it);
    const x = snap(wx - size.w / 2, snapOn);
    const y = snap(wy - size.h / 2, snapOn);
    if (it.kind === 'zone') {
      const z: FpZone = { id: uid('z'), name: nextZoneName(d), x, y, ...size, color: ZONE_COLORS[d.zones.length % ZONE_COLORS.length] };
      commit(grow({ ...d, zones: [...d.zones, z] }));
      setSel([z.id]);
      return;
    }
    if (it.kind === 'room') {
      const r: FpRoom = { id: uid('r'), name: it.name, x, y, ...size };
      commit(grow({ ...d, rooms: [...d.rooms, r] }));
      setSel([r.id]);
      return;
    }
    let zones = d.zones;
    let zone = zoneAt(d, x + size.w / 2, y + size.h / 2);
    if (!zone) {
      const pad = 30;
      zone = { id: uid('z'), name: nextZoneName(d), x: x - pad, y: y - pad - 20, w: size.w + pad * 2, h: size.h + pad * 2 + 20, color: ZONE_COLORS[d.zones.length % ZONE_COLORS.length] };
      zones = [...zones, zone];
      toast(`구역 밖에 놓아 새 구역 '${zone.name}'을(를) 만들었습니다. 되돌리려면 ⌘Z / Ctrl+Z.`);
    }
    const block = blockSeats(it.rows, it.cols, it.back);
    const nums = nextSeatNumbers({ ...d, zones }, zone.id, block.length);
    const seats: FpSeat[] = block.map((b, i) => ({ id: uid('s'), zoneId: zone.id, number: nums[i], x: x + b.x - zone.x, y: y + b.y - zone.y, w: SEAT_W, h: SEAT_H, rot: b.rot }));
    commit(grow(fitZones({ ...d, zones, seats: [...d.seats, ...seats] }, new Set([zone.id]))));
    setSel(seats.map((s) => s.id));
  };

  const startPalette = (e: React.PointerEvent, it: PaletteItem, label: string) =>
    beginDrag(e, {
      payload: it,
      label: <span className="chip on">{label}</span>,
      onDrop: (d) => {
        if (d.target !== 'design-canvas') return;
        const w = vp.current!.toWorld(d.clientX, d.clientY);
        place(it, w.x, w.y);
      },
    });
  const placeCenter = (it: PaletteItem) => {
    const el = vp.current!.el()!;
    const r = el.getBoundingClientRect();
    const w = vp.current!.toWorld(r.left + r.width / 2, r.top + r.height / 2);
    place(it, w.x, w.y);
  };

  // ---- 그리기
  const bounds = useMemo(() => contentBox(doc), [doc]);
  const selected = useMemo(() => {
    const zones = doc.zones.filter((z) => selSet.has(z.id));
    const seats = doc.seats.filter((s) => selSet.has(s.id));
    const rooms = doc.rooms.filter((r) => selSet.has(r.id));
    return { zones, seats, rooms, bg: selSet.has('bg') };
  }, [doc, selSet]);

  const seatLayer = useMemo(
    () =>
      doc.seats.map((s) => {
        const z = zoneById.get(s.zoneId);
        if (!z) return null;
        const u = props.usage.get(seatKey({ building: meta.building, floor: meta.floor, zone: z.name, number: s.number }));
        const used = !!u && (u.cur.length > 0 || u.next.length > 0);
        return (
          <SeatGlyph
            key={s.id}
            id={s.id}
            type="seat"
            x={z.x + s.x}
            y={z.y + s.y}
            w={s.w}
            h={s.h}
            rot={s.rot}
            label={s.number || '?'}
            className={`${selSet.has(s.id) ? 'sel' : ''} ${issueIds.has(s.id) ? 'bad' : ''} ${used ? 'used' : ''}`}
            title={u ? [u.cur.length ? `AS-IS: ${u.cur.join(', ')}` : '', u.next.length ? `TO-BE: ${u.next.join(', ')}` : ''].filter(Boolean).join('\n') : undefined}
          />
        );
      }),
    [doc.seats, zoneById, selSet, issueIds, props.usage, meta.building, meta.floor],
  );

  const single = sel.length === 1 ? (selected.zones[0] ?? selected.rooms[0] ?? (selected.bg ? doc.background : null)) : null;

  return (
    <div className="designer">
      <aside className="fp-side palette">
        <div className="palette-sec">
          <div className="palette-title">구역</div>
          <PaletteButton label="구역 추가" hint="A·B·C·D…" onDown={(e) => startPalette(e, { kind: 'zone' }, '구역')} onClick={() => placeCenter({ kind: 'zone' })} />
        </div>
        <div className="palette-sec">
          <div className="palette-title">좌석</div>
          {PRESETS.map((p) => (
            <PaletteButton
              key={p.label}
              label={p.label}
              preview={<BlockPreview rows={p.rows} cols={p.cols} back={p.back} />}
              onDown={(e) => startPalette(e, { kind: 'seats', rows: p.rows, cols: p.cols, back: p.back }, p.label)}
              onClick={() => placeCenter({ kind: 'seats', rows: p.rows, cols: p.cols, back: p.back })}
            />
          ))}
          <CustomBlock onDown={(e, it, label) => startPalette(e, it, label)} onClick={placeCenter} />
        </div>
        <div className="palette-sec">
          <div className="palette-title">공간</div>
          <div className="room-presets">
            {ROOM_NAMES.map((n) => (
              <button
                key={n}
                type="button"
                className="chip draggable"
                onPointerDown={(e) => startPalette(e, { kind: 'room', name: n }, n)}
                onClick={() => placeCenter({ kind: 'room', name: n })}
              >
                {n}
              </button>
            ))}
          </div>
        </div>
        <div className="palette-help small muted">
          끌어다 도면에 놓거나 눌러서 가운데에 추가합니다. 좌석은 놓은 구역에 속하고 번호가 이어서 붙습니다.
          <br />
          <b>휠</b> 확대 · <b>스페이스+끌기</b> 이동 · <b>R</b> 회전(여러 개면 묶음째) · <b>⌘D</b> 복제 · <b>⌘Z</b> 되돌리기 · <b>방향키</b> 미세 이동
        </div>
      </aside>

      <section className="fp-main">
        <div className="fp-toolbar">
          <div className="seg">
            <button type="button" className={`btn sm ${!hand ? 'on' : ''}`} onClick={() => setHand(false)} title="선택·이동">
              ↖ 선택
            </button>
            <button type="button" className={`btn sm ${hand ? 'on' : ''}`} onClick={() => setHand(true)} title="화면 이동">
              ✋ 화면 이동
            </button>
          </div>
          <label className="check small">
            <input type="checkbox" checked={snapOn} onChange={(e) => setSnapOn(e.target.checked)} /> 격자 맞춤
          </label>
          {doc.background && (
            <label className="check small">
              <input
                type="checkbox"
                checked={bgEdit}
                onChange={(e) => {
                  setBgEdit(e.target.checked);
                  setSel(e.target.checked ? ['bg'] : []);
                }}
              />{' '}
              배경 위치 조정
            </label>
          )}
          <div className="grow" />
          <button type="button" className="btn sm" onClick={undo} disabled={!past.current.length} title="되돌리기 (⌘Z)">
            ↶
          </button>
          <button type="button" className="btn sm" onClick={redo} disabled={!future.current.length} title="다시 실행 (⇧⌘Z)">
            ↷
          </button>
          <span className={`small ${dirty ? 'warn-text' : 'muted'}`}>{dirty ? '저장하지 않은 변경' : '저장됨'}</span>
          <button type="button" className="btn sm primary" onClick={() => void save()} disabled={busy || !dirty}>
            저장
          </button>
        </div>
        {stale && (
          <div className="notice warn row" style={{ margin: '0 12px 8px' }}>
            다른 곳에서 이 도면이 바뀌었습니다. 지금 변경을 저장하면 거부됩니다.
            <button className="btn sm" onClick={() => reset(fp)}>
              내 변경 버리고 다시 불러오기
            </button>
          </div>
        )}
        <Viewport
          ref={vp}
          bounds={bounds}
          fitKey={`d${fp.id}`}
          className={`design-vp${hand ? ' hand' : ''}`}
          dropId="design-canvas"
          panWhen={() => hand || space.current}
          onPointerDown={onPointerDown}
          onDoubleClick={(e) => {
            const id = (e.target as Element).closest('[data-id]')?.getAttribute('data-id');
            const z = id ? docRef.current.zones.find((q) => q.id === id) : null;
            if (z) vp.current!.fit({ x: z.x - 20, y: z.y - 20, w: z.w + 40, h: z.h + 40 });
          }}
          defs={
            <pattern id="grid" width={GRID * 5} height={GRID * 5} patternUnits="userSpaceOnUse">
              <path d={`M ${GRID * 5} 0 L 0 0 0 ${GRID * 5}`} fill="none" stroke="#e8ebf0" strokeWidth="1" />
            </pattern>
          }
        >
          <rect x={-5000} y={-5000} width={10000 + doc.width} height={10000 + doc.height} fill="url(#grid)" />
          <rect className="floor-frame" x={0} y={0} width={doc.width} height={doc.height} />
          {doc.background && fp.bgMime && (
            <g data-id={bgEdit ? 'bg' : undefined} data-type={bgEdit ? 'bg' : undefined} style={{ pointerEvents: bgEdit ? 'auto' : 'none' }}>
              <image
                href={`/api/floorplans/${fp.id}/background?v=${bgRev}`}
                x={doc.background.x}
                y={doc.background.y}
                width={doc.background.w}
                height={doc.background.h}
                opacity={doc.background.opacity}
                preserveAspectRatio="none"
              />
            </g>
          )}
          <g style={{ pointerEvents: bgEdit ? 'none' : undefined }}>
            {doc.rooms.map((r) => (
              <RoomShape key={r.id} r={r} id={r.id} className={selSet.has(r.id) ? 'sel' : ''} />
            ))}
            {doc.zones.map((z) => (
              <ZoneFrame key={z.id} z={z} id={z.id} className={`${selSet.has(z.id) ? 'sel' : ''} ${issueIds.has(z.id) ? 'bad' : ''}`} />
            ))}
            {seatLayer}
          </g>
          {single && <Handles box={single} />}
          {sel.length > 1 && <SelBox doc={doc} sel={selected} />}
          {marquee && <rect className="marquee" x={marquee.x} y={marquee.y} width={marquee.w} height={marquee.h} />}
          <PalettePreview snapOn={snapOn} />
        </Viewport>
      </section>

      <aside className="fp-side props">
        <Props
          doc={doc}
          meta={meta}
          setMeta={(m) => {
            setMeta(m);
            markDirty(true);
          }}
          selected={selected}
          sel={sel}
          setSel={setSel}
          issues={issues}
          commit={commit}
          remove={() => remove(new Set(sel.filter((id) => id !== 'bg')))}
          rotate={rotate}
          duplicate={duplicate}
          usage={props.usage}
          hasBg={!!fp.bgMime}
          onUpload={() => fileInput.current?.click()}
          onRemoveBg={() => void removeBg()}
          focusZone={(z) => vp.current!.fit({ x: z.x - 20, y: z.y - 20, w: z.w + 40, h: z.h + 40 })}
          busy={busy}
        />
        <input
          ref={fileInput}
          type="file"
          accept="image/png,image/jpeg,image/webp,image/svg+xml"
          hidden
          onChange={(e) => {
            const f = e.target.files?.[0];
            e.target.value = '';
            if (f) void uploadBg(f);
          }}
        />
      </aside>
    </div>
  );
}

function PaletteButton(props: { label: string; hint?: string; preview?: React.ReactNode; onDown: (e: React.PointerEvent) => void; onClick: () => void }) {
  return (
    <button type="button" className="palette-item draggable" onPointerDown={props.onDown} onClick={props.onClick}>
      {props.preview ?? <span className="palette-zone" />}
      <span>
        {props.label}
        {props.hint && <span className="faint small"> {props.hint}</span>}
      </span>
    </button>
  );
}

function BlockPreview({ rows, cols, back }: { rows: number; cols: number; back: boolean }) {
  const b = blockSeats(rows, cols, back);
  const w = Math.max(...b.map((s) => s.x)) + SEAT_W;
  const h = Math.max(...b.map((s) => s.y)) + SEAT_H;
  return (
    <svg className="palette-prev" viewBox={`-4 -10 ${w + 8} ${h + 20}`}>
      {b.map((s, i) => (
        <SeatGlyph key={i} x={s.x} y={s.y} w={SEAT_W} h={SEAT_H} rot={s.rot} label="" />
      ))}
    </svg>
  );
}

function CustomBlock(props: { onDown: (e: React.PointerEvent, it: PaletteItem, label: string) => void; onClick: (it: PaletteItem) => void }) {
  const [rows, setRows] = useState(2);
  const [cols, setCols] = useState(5);
  const it: PaletteItem = { kind: 'seats', rows, cols, back: rows > 1 };
  const label = `${rows}×${cols}`;
  return (
    <div className="custom-block">
      <input className="input sm num" type="number" min={1} max={20} value={rows} onChange={(e) => setRows(Math.max(1, Math.min(20, Number(e.target.value) || 1)))} aria-label="줄 수" />
      ×
      <input className="input sm num" type="number" min={1} max={30} value={cols} onChange={(e) => setCols(Math.max(1, Math.min(30, Number(e.target.value) || 1)))} aria-label="한 줄 좌석 수" />
      <button type="button" className="btn sm draggable" onPointerDown={(e) => props.onDown(e, it, label)} onClick={() => props.onClick(it)}>
        직접 지정
      </button>
    </div>
  );
}

/** 도구를 끌고 있을 때 놓일 자리 */
function PalettePreview({ snapOn }: { snapOn: boolean }) {
  const d = useDrag();
  const { toWorld } = useView();
  if (!d || d.over !== 'design-canvas') return null;
  const it = d.spec.payload as PaletteItem;
  if (!it || !('kind' in it)) return null;
  const w = toWorld(d.x, d.y);
  const size = itemSize(it);
  const x = snap(w.x - size.w / 2, snapOn);
  const y = snap(w.y - size.h / 2, snapOn);
  return (
    <g className="preview" pointerEvents="none">
      {it.kind === 'seats' ? (
        blockSeats(it.rows, it.cols, it.back).map((b, i) => <SeatGlyph key={i} x={x + b.x} y={y + b.y} w={SEAT_W} h={SEAT_H} rot={b.rot} label="" />)
      ) : (
        <rect x={x} y={y} width={size.w} height={size.h} rx={6} className="preview-rect" />
      )}
    </g>
  );
}

const HANDLES: Handle[] = ['nw', 'n', 'ne', 'e', 'se', 's', 'sw', 'w'];
function Handles({ box }: { box: Box }) {
  const { view } = useView();
  const s = 8 / view.k;
  const pos = (h: Handle) => ({
    x: h.includes('w') ? box.x : h.includes('e') ? box.x + box.w : box.x + box.w / 2,
    y: h.includes('n') ? box.y : h.includes('s') ? box.y + box.h : box.y + box.h / 2,
  });
  return (
    <g>
      <rect className="sel-outline" x={box.x} y={box.y} width={box.w} height={box.h} style={{ strokeWidth: 1.5 / view.k }} />
      {HANDLES.map((h) => {
        const p = pos(h);
        return <rect key={h} data-handle={h} className={`handle h-${h}`} x={p.x - s / 2} y={p.y - s / 2} width={s} height={s} style={{ strokeWidth: 1 / view.k }} />;
      })}
    </g>
  );
}

function SelBox({ doc, sel }: { doc: FloorPlanDoc; sel: { zones: FpZone[]; seats: FpSeat[]; rooms: FpRoom[] } }) {
  const { view } = useView();
  const zones = new Map(doc.zones.map((z) => [z.id, z]));
  const boxes: Box[] = [...sel.zones, ...sel.rooms];
  for (const s of sel.seats) {
    const z = zones.get(s.zoneId);
    if (!z) continue;
    const b = seatBox(s);
    boxes.push({ ...b, x: b.x + z.x, y: b.y + z.y });
  }
  if (!boxes.length) return null;
  const x = Math.min(...boxes.map((b) => b.x)) - 4;
  const y = Math.min(...boxes.map((b) => b.y)) - 4;
  const w = Math.max(...boxes.map((b) => b.x + b.w)) + 4 - x;
  const h = Math.max(...boxes.map((b) => b.y + b.h)) + 4 - y;
  return <rect className="sel-outline dashed" x={x} y={y} width={w} height={h} style={{ strokeWidth: 1 / view.k, strokeDasharray: `${4 / view.k} ${3 / view.k}` }} />;
}

// ---- 오른쪽 속성 창
const Props = memo(function Props(p: {
  doc: FloorPlanDoc;
  meta: { building: string; floor: string };
  setMeta: (m: { building: string; floor: string }) => void;
  selected: { zones: FpZone[]; seats: FpSeat[]; rooms: FpRoom[]; bg: boolean };
  sel: string[];
  setSel: (s: string[]) => void;
  issues: ReturnType<typeof docIssues>;
  commit: (d: FloorPlanDoc) => void;
  remove: () => void;
  rotate: (deg: number) => void;
  duplicate: () => void;
  usage: Map<string, SeatUse>;
  hasBg: boolean;
  onUpload: () => void;
  onRemoveBg: () => void;
  focusZone: (z: FpZone) => void;
  busy: boolean;
}) {
  const { doc, selected } = p;
  const { zones, seats, rooms } = selected;
  const zoneById = new Map(doc.zones.map((z) => [z.id, z]));
  const setZone = (id: string, patch: Partial<FpZone>) => p.commit({ ...doc, zones: doc.zones.map((z) => (z.id === id ? { ...z, ...patch } : z)) });
  const setRoom = (id: string, patch: Partial<FpRoom>) => p.commit({ ...doc, rooms: doc.rooms.map((r) => (r.id === id ? { ...r, ...patch } : r)) });
  const setSeat = (id: string, patch: Partial<FpSeat>) => p.commit({ ...doc, seats: doc.seats.map((s) => (s.id === id ? { ...s, ...patch } : s)) });

  if (p.sel.length === 0)
    return (
      <div className="col">
        <h3>층 정보</h3>
        <div className="row">
          <label className="field grow">
            <span>건물</span>
            <BlurInput value={p.meta.building} onCommit={(v) => p.setMeta({ ...p.meta, building: v })} />
          </label>
          <label className="field" style={{ width: 70 }}>
            <span>층</span>
            <BlurInput value={p.meta.floor} onCommit={(v) => p.setMeta({ ...p.meta, floor: v })} />
          </label>
        </div>
        <div className="small muted">이름을 바꾸고 저장하면 배치표의 좌석도 함께 바뀝니다.</div>
        <div className="row">
          <label className="field" style={{ width: 90 }}>
            <span>도면 폭</span>
            <NumInput value={doc.width} onCommit={(v) => p.commit({ ...doc, width: Math.max(200, v) })} />
          </label>
          <label className="field" style={{ width: 90 }}>
            <span>높이</span>
            <NumInput value={doc.height} onCommit={(v) => p.commit({ ...doc, height: Math.max(200, v) })} />
          </label>
          <button
            type="button"
            className="btn sm"
            style={{ alignSelf: 'flex-end' }}
            onClick={() => {
              const b = contentBox({ ...doc, width: 0, height: 0 });
              p.commit({ ...doc, width: Math.ceil((b.x + b.w + 40) / GRID) * GRID, height: Math.ceil((b.y + b.h + 40) / GRID) * GRID });
            }}
          >
            내용에 맞춤
          </button>
        </div>

        <h3 className="gap-top">배경 도면</h3>
        {p.hasBg && doc.background ? (
          <>
            <label className="field">
              <span>투명도 {Math.round(doc.background.opacity * 100)}%</span>
              <input
                type="range"
                min={0.05}
                max={1}
                step={0.05}
                value={doc.background.opacity}
                onChange={(e) => p.commit({ ...doc, background: { ...doc.background!, opacity: Number(e.target.value) } })}
              />
            </label>
            <div className="row">
              <label className="field" style={{ width: 90 }}>
                <span>폭</span>
                <NumInput
                  value={doc.background.w}
                  onCommit={(v) => {
                    const b = doc.background!;
                    const w = Math.max(10, v);
                    p.commit({ ...doc, background: { ...b, w, h: Math.round((b.h / b.w) * w) } });
                  }}
                />
              </label>
              <label className="field" style={{ width: 70 }}>
                <span>X</span>
                <NumInput value={doc.background.x} onCommit={(v) => p.commit({ ...doc, background: { ...doc.background!, x: v } })} />
              </label>
              <label className="field" style={{ width: 70 }}>
                <span>Y</span>
                <NumInput value={doc.background.y} onCommit={(v) => p.commit({ ...doc, background: { ...doc.background!, y: v } })} />
              </label>
            </div>
            <div className="small muted">‘배경 위치 조정’을 켜면 끌어서 옮기고 모서리로 크기를 바꿉니다. 책상 크기가 좌석과 맞도록 폭을 조절하세요.</div>
            <div className="row">
              <button type="button" className="btn sm" onClick={p.onUpload} disabled={p.busy}>
                다른 이미지로 바꾸기
              </button>
              <button type="button" className="btn sm danger" onClick={p.onRemoveBg} disabled={p.busy}>
                지우기
              </button>
            </div>
          </>
        ) : (
          <>
            <div className="small muted">건물 도면 이미지(PNG·JPG·WebP·SVG)를 깔고 그 위에 좌석을 맞춰 놓을 수 있습니다. PDF·CAD 도면은 이미지로 내보내 올리세요.</div>
            <button type="button" className="btn sm" onClick={p.onUpload} disabled={p.busy}>
              도면 이미지 올리기
            </button>
          </>
        )}

        <h3 className="gap-top">구역 ({doc.zones.length}) · 좌석 {doc.seats.length.toLocaleString()}석</h3>
        <ul className="zone-list">
          {doc.zones.map((z) => (
            <li key={z.id}>
              <button type="button" className="linkish" onClick={() => p.setSel([z.id])}>
                <i className="swatch" style={{ background: z.color }} />
                {z.name || '(이름 없음)'}
              </button>
              <span className="muted small num">{doc.seats.filter((s) => s.zoneId === z.id).length}석</span>
            </li>
          ))}
        </ul>
        <IssueList issues={p.issues} setSel={p.setSel} />
      </div>
    );

  if (zones.length === 1 && p.sel.length === 1) {
    const z = zones[0];
    const n = doc.seats.filter((s) => s.zoneId === z.id).length;
    return (
      <div className="col">
        <h3>구역</h3>
        <label className="field">
          <span>이름</span>
          <BlurInput value={z.name} onCommit={(v) => setZone(z.id, { name: v })} />
        </label>
        <div className="swatches">
          {ZONE_COLORS.map((c) => (
            <button key={c} type="button" className={`swatch-btn ${z.color === c ? 'on' : ''}`} style={{ background: c }} onClick={() => setZone(z.id, { color: c })} aria-label={c} />
          ))}
        </div>
        <div className="row">
          <label className="field" style={{ width: 90 }}>
            <span>폭</span>
            <NumInput value={z.w} onCommit={(v) => setZone(z.id, { w: Math.max(30, v) })} />
          </label>
          <label className="field" style={{ width: 90 }}>
            <span>높이</span>
            <NumInput value={z.h} onCommit={(v) => setZone(z.id, { h: Math.max(30, v) })} />
          </label>
        </div>
        <div className="small muted">좌석 {n}석. 구역을 옮기면 좌석이 함께 움직입니다. 이름을 바꾸고 저장하면 배치표의 구역 이름도 바뀝니다.</div>
        <div className="row">
          <button type="button" className="btn sm" onClick={() => p.setSel(doc.seats.filter((s) => s.zoneId === z.id).map((s) => s.id))} disabled={!n}>
            구역 좌석 모두 선택
          </button>
          <button type="button" className="btn sm" onClick={() => p.focusZone(z)}>
            이 구역 확대
          </button>
        </div>
        <div className="row">
          <button type="button" className="btn sm" onClick={p.duplicate}>
            구역 복제 (⌘D)
          </button>
          <button type="button" className="btn sm danger" onClick={p.remove}>
            구역과 좌석 지우기
          </button>
        </div>
      </div>
    );
  }

  if (rooms.length === 1 && p.sel.length === 1) {
    const r = rooms[0];
    return (
      <div className="col">
        <h3>공간</h3>
        <label className="field">
          <span>이름</span>
          <BlurInput value={r.name} onCommit={(v) => setRoom(r.id, { name: v })} />
        </label>
        <div className="row">
          <label className="field" style={{ width: 90 }}>
            <span>폭</span>
            <NumInput value={r.w} onCommit={(v) => setRoom(r.id, { w: Math.max(10, v) })} />
          </label>
          <label className="field" style={{ width: 90 }}>
            <span>높이</span>
            <NumInput value={r.h} onCommit={(v) => setRoom(r.id, { h: Math.max(10, v) })} />
          </label>
        </div>
        <div className="small muted">좌석이 아닌 공간(회의실·창고·엘리베이터 등)으로, 도면에서 위치를 알아보기 쉽게 합니다.</div>
        <button type="button" className="btn sm danger" onClick={p.remove}>
          지우기
        </button>
      </div>
    );
  }

  if (seats.length && seats.length === p.sel.length) {
    const one = seats.length === 1 ? seats[0] : null;
    const z = one ? zoneById.get(one.zoneId) : null;
    const u = one && z ? p.usage.get(seatKey({ building: p.meta.building, floor: p.meta.floor, zone: z.name, number: one.number })) : undefined;
    return (
      <div className="col">
        <h3>{one ? '좌석' : `좌석 ${seats.length}석`}</h3>
        {one && z && (
          <>
            <div className="row">
              <label className="field" style={{ width: 90 }}>
                <span>번호</span>
                <BlurInput value={one.number} onCommit={(v) => setSeat(one.id, { number: v })} />
              </label>
              <label className="field grow">
                <span>구역</span>
                <select
                  className="input"
                  value={one.zoneId}
                  onChange={(e) => {
                    const nz = zoneById.get(e.target.value)!;
                    setSeat(one.id, { zoneId: nz.id, x: one.x + z.x - nz.x, y: one.y + z.y - nz.y });
                  }}
                >
                  {doc.zones.map((q) => (
                    <option key={q.id} value={q.id}>
                      {q.name}
                    </option>
                  ))}
                </select>
              </label>
            </div>
            <dl className="kv small">
              <dt>AS-IS</dt>
              <dd>{u?.cur.length ? u.cur.join(', ') : <span className="faint">비어 있음</span>}</dd>
              <dt>TO-BE</dt>
              <dd>{u?.next.length ? u.next.join(', ') : <span className="faint">비어 있음</span>}</dd>
            </dl>
          </>
        )}
        <div className="row">
          <button type="button" className="btn sm" onClick={() => p.rotate(-90)} title="⇧R">
            ⟲ 90°
          </button>
          <button type="button" className="btn sm" onClick={() => p.rotate(90)} title="R">
            ⟳ 90°
          </button>
          <button type="button" className="btn sm" onClick={p.duplicate}>
            복제 (⌘D)
          </button>
        </div>
        {seats.length > 1 && <Renumber doc={doc} seats={seats} commit={p.commit} />}
        {seats.length > 1 && <Align doc={doc} seats={seats} commit={p.commit} />}
        <button type="button" className="btn sm danger" onClick={p.remove}>
          지우기 (Delete)
        </button>
      </div>
    );
  }

  return (
    <div className="col">
      <h3>{p.sel.length}개 선택</h3>
      <div className="small muted">
        구역 {zones.length} · 좌석 {seats.length} · 공간 {rooms.length}
      </div>
      <div className="row">
        <button type="button" className="btn sm" onClick={p.duplicate}>
          복제 (⌘D)
        </button>
        <button type="button" className="btn sm danger" onClick={p.remove}>
          지우기
        </button>
      </div>
    </div>
  );
});

function Renumber({ doc, seats, commit }: { doc: FloorPlanDoc; seats: FpSeat[]; commit: (d: FloorPlanDoc) => void }) {
  const [start, setStart] = useState('1');
  const [prefix, setPrefix] = useState('');
  const [order, setOrder] = useState<'row' | 'col'>('row');
  const zoneIds = [...new Set(seats.map((s) => s.zoneId))];
  const apply = () => {
    const n0 = Math.floor(Number(start));
    if (!Number.isFinite(n0)) return;
    const ids = new Set(seats.map((s) => s.id));
    const nums = new Map<string, string>();
    for (const zid of zoneIds) {
      const list = readingOrder(
        seats.filter((s) => s.zoneId === zid),
        (s) => seatBox(s),
        order,
      );
      list.forEach((s, i) => nums.set(s.id, `${prefix}${n0 + i}`));
      // 선택하지 않은 같은 구역 좌석과 겹치면 알린다
      const others = new Set(doc.seats.filter((s) => s.zoneId === zid && !ids.has(s.id)).map((s) => normKey(s.number)));
      const clash = list.filter((s) => others.has(normKey(nums.get(s.id)!)));
      if (clash.length && !confirmDialog(`같은 구역의 다른 좌석과 번호 ${clash.length}개가 겹칩니다. 그래도 바꿀까요?`)) return;
    }
    commit({ ...doc, seats: doc.seats.map((s) => (nums.has(s.id) ? { ...s, number: nums.get(s.id)! } : s)) });
  };
  return (
    <div className="box col" style={{ gap: 8 }}>
      <div className="strong small">번호 다시 매기기</div>
      <div className="row">
        <input className="input sm" style={{ width: 60 }} placeholder="앞말" value={prefix} onChange={(e) => setPrefix(e.target.value)} aria-label="번호 앞말" />
        <input className="input sm num" style={{ width: 60 }} value={start} onChange={(e) => setStart(e.target.value)} aria-label="시작 번호" />
        <select className="input sm" value={order} onChange={(e) => setOrder(e.target.value as 'row' | 'col')}>
          <option value="row">행 우선 →</option>
          <option value="col">열 우선 ↓</option>
        </select>
        <button type="button" className="btn sm" onClick={apply}>
          적용
        </button>
      </div>
      {zoneIds.length > 1 && <div className="small muted">여러 구역의 좌석입니다. 구역마다 따로 매깁니다.</div>}
    </div>
  );
}

function Align({ doc, seats, commit }: { doc: FloorPlanDoc; seats: FpSeat[]; commit: (d: FloorPlanDoc) => void }) {
  const zones = new Map(doc.zones.map((z) => [z.id, z]));
  const abs = (s: FpSeat) => {
    const z = zones.get(s.zoneId)!;
    return { x: z.x + s.x, y: z.y + s.y };
  };
  const set = (fn: (s: FpSeat, a: { x: number; y: number }) => { x?: number; y?: number }) => {
    const m = new Map(seats.map((s) => [s.id, s]));
    commit({
      ...doc,
      seats: doc.seats.map((s) => {
        if (!m.has(s.id)) return s;
        const z = zones.get(s.zoneId)!;
        const a = abs(s);
        const r = fn(s, a);
        return { ...s, x: (r.x ?? a.x) - z.x, y: (r.y ?? a.y) - z.y };
      }),
    });
  };
  const distribute = (axis: 'x' | 'y') => {
    const list = [...seats].sort((a, b) => abs(a)[axis] - abs(b)[axis]);
    const first = abs(list[0])[axis];
    const last = abs(list[list.length - 1])[axis];
    const step = (last - first) / (list.length - 1);
    const pos = new Map(list.map((s, i) => [s.id, first + step * i]));
    set((s) => ({ [axis]: Math.round(pos.get(s.id)!) }));
  };
  return (
    <div className="row">
      <button type="button" className="btn sm" onClick={() => set(() => ({ x: Math.min(...seats.map((s) => abs(s).x)) }))}>
        왼쪽 맞춤
      </button>
      <button type="button" className="btn sm" onClick={() => set(() => ({ y: Math.min(...seats.map((s) => abs(s).y)) }))}>
        위 맞춤
      </button>
      <button type="button" className="btn sm" onClick={() => distribute('x')} disabled={seats.length < 3}>
        가로 간격 같게
      </button>
      <button type="button" className="btn sm" onClick={() => distribute('y')} disabled={seats.length < 3}>
        세로 간격 같게
      </button>
    </div>
  );
}

function IssueList({ issues, setSel }: { issues: ReturnType<typeof docIssues>; setSel: (s: string[]) => void }) {
  if (!issues.length) return null;
  return (
    <div className="notice warn" style={{ padding: 8 }}>
      <div className="strong small">확인할 문제 {issues.length}건</div>
      <ul className="plain-list small">
        {issues.slice(0, 30).map((i, k) => (
          <li key={k}>
            <button type="button" className="linkish" onClick={() => setSel(i.ids)}>
              {i.message}
            </button>
          </li>
        ))}
      </ul>
    </div>
  );
}

/** 입력을 마치면(포커스를 잃거나 Enter) 반영 */
function BlurInput({ value, onCommit }: { value: string; onCommit: (v: string) => void }) {
  const [v, setV] = useState(value);
  useEffect(() => setV(value), [value]);
  const done = () => v.trim() !== value && onCommit(v.trim());
  return <input className="input" value={v} onChange={(e) => setV(e.target.value)} onBlur={done} onKeyDown={(e) => e.key === 'Enter' && (e.currentTarget as HTMLInputElement).blur()} />;
}

function NumInput({ value, onCommit }: { value: number; onCommit: (v: number) => void }) {
  const [v, setV] = useState(String(Math.round(value)));
  useEffect(() => setV(String(Math.round(value))), [value]);
  const done = () => {
    const n = Number(v);
    if (Number.isFinite(n) && Math.round(n) !== Math.round(value)) onCommit(Math.round(n));
    else setV(String(Math.round(value)));
  };
  return <input className="input num" value={v} onChange={(e) => setV(e.target.value)} onBlur={done} onKeyDown={(e) => e.key === 'Enter' && (e.currentTarget as HTMLInputElement).blur()} />;
}
