/**
 * 직원 안내 화면의 작은 도면: 지금 자리와 새 자리를 층 도면 위에 표시한다.
 * 다른 직원 정보는 없이 좌석 배치·구역·공간(엘리베이터 등)만 그린다.
 */
import { useState } from 'react';
import { placedSeats, type FloorPlanDoc } from '../../../shared/floorplan.ts';
import { floorLabel, seatKey } from '../../../shared/seats.ts';
import type { Seat } from '../../../shared/types.ts';
import { ARROW_DEFS, curvePath, RoomShape, SeatGlyph, ZoneFrame } from './shapes.tsx';
import type { Box } from './Viewport.tsx';

export interface MiniFloor {
  id: number;
  building: string;
  floor: string;
  doc: FloorPlanDoc;
  bgRev: number;
  hasBg: boolean;
}

function floorBox(doc: FloorPlanDoc): Box {
  const boxes: Box[] = [...doc.zones, ...doc.rooms];
  if (!boxes.length) return { x: 0, y: 0, w: doc.width, h: doc.height };
  const x = Math.min(...boxes.map((b) => b.x)) - 30;
  const y = Math.min(...boxes.map((b) => b.y)) - 30;
  return { x, y, w: Math.max(...boxes.map((b) => b.x + b.w)) + 30 - x, h: Math.max(...boxes.map((b) => b.y + b.h)) + 30 - y };
}

export function SeatMiniMaps(props: { floors: MiniFloor[]; cur: Seat | null; next: Seat | null; stay: boolean; bgUrl: (id: number, rev: number) => string }) {
  const curKey = props.cur ? seatKey(props.cur) : null;
  const nextKey = props.next && !props.stay ? seatKey(props.next) : null;
  // 새 자리가 있는 층을 먼저
  const list = props.floors
    .map((f) => {
      const seats = placedSeats(f.building, f.floor, f.doc);
      return { f, seats, cur: seats.find((s) => s.key === curKey) ?? null, next: seats.find((s) => s.key === nextKey) ?? null };
    })
    .filter((x) => x.cur || x.next)
    .sort((a, b) => Number(!!b.next) - Number(!!a.next));
  if (!list.length) return null;
  return (
    <>
      {list.map((x) => (
        <MiniFloorMap key={x.f.id} {...x} stay={props.stay} bgUrl={props.bgUrl} />
      ))}
    </>
  );
}

function MiniFloorMap(props: {
  f: MiniFloor;
  seats: ReturnType<typeof placedSeats>;
  cur: ReturnType<typeof placedSeats>[number] | null;
  next: ReturnType<typeof placedSeats>[number] | null;
  stay: boolean;
  bgUrl: (id: number, rev: number) => string;
}) {
  const { f, cur, next } = props;
  const [all, setAll] = useState(false);
  const marks = [cur, next].filter((m): m is NonNullable<typeof m> => !!m);
  const whole = floorBox(f.doc);
  let box = whole;
  if (!all) {
    const x1 = Math.min(...marks.map((m) => m.cx)) - 220;
    const y1 = Math.min(...marks.map((m) => m.cy)) - 160;
    const x2 = Math.max(...marks.map((m) => m.cx)) + 220;
    const y2 = Math.max(...marks.map((m) => m.cy)) + 160;
    const w = Math.max(x2 - x1, 440);
    const h = Math.max(y2 - y1, 300);
    box = { x: (x1 + x2) / 2 - w / 2, y: (y1 + y2) / 2 - h / 2, w, h };
  }
  // 화면에서 비슷한 크기로 보이도록 표시 글자는 보이는 범위에 맞춘다
  const u = box.w / 360;
  const bg = f.doc.background;
  const title = next ? (props.stay ? '내 자리' : '새 자리') : '지금 자리';
  // 좌석 위(겹치면 아래)에 붙이는 이름표
  type Mark = NonNullable<typeof cur>;
  const fs = 13 * u;
  const ph = fs * 1.6;
  const pillRect = (m: Mark, text: string, below: boolean) => {
    const w = (text.length * 0.95 + 1.4) * fs;
    const hh = (m.fp.rot % 180 ? m.fp.w : m.fp.h) / 2;
    const y = below ? m.cy + hh + 10 * u : m.cy - hh - 10 * u - ph;
    return { x: m.cx - w / 2, y, w, h: ph };
  };
  const pills: { m: Mark; text: string; cls: string }[] = [];
  if (next && !props.stay) pills.push({ m: next, text: `새 자리 ${next.zone.name}-${next.fp.number}`, cls: 'next' });
  const curNo = `${cur?.zone.name}-${cur?.fp.number}`;
  if (cur) pills.push({ m: cur, text: props.stay ? `내 자리 ${curNo}` : next ? `지금 ${curNo}` : `지금 자리 ${curNo}`, cls: 'cur' });
  const overlap = (a: Box, b: Box) => a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;
  const placed = (() => {
    const tries: boolean[][] = pills.length < 2 ? [[false]] : [[false, false], [false, true], [true, false], [true, true]];
    for (const t of tries) {
      const rects = pills.map((p, i) => pillRect(p.m, p.text, t[i]));
      if (rects.length < 2 || !overlap(rects[0], rects[1])) return rects;
    }
    return pills.map((p, i) => pillRect(p.m, p.text, i === 1));
  })();
  // 바로 옆 좌석이면 화살표 대신 이름표만
  const showArrow = !!cur && !!next && !props.stay && Math.hypot(cur.cx - next.cx, cur.cy - next.cy) > 90;
  return (
    <section className="panel">
      <div className="panel-head" style={{ padding: '10px 12px' }}>
        <h3>
          {title} · {f.building} {floorLabel(f.floor)}
        </h3>
        <div className="grow" />
        <div className="seg">
          <button type="button" className={`btn sm ${!all ? 'on' : ''}`} onClick={() => setAll(false)}>
            자리 주변
          </button>
          <button type="button" className={`btn sm ${all ? 'on' : ''}`} onClick={() => setAll(true)}>
            층 전체
          </button>
        </div>
      </div>
      <svg className="mini-map" viewBox={`${box.x} ${box.y} ${box.w} ${box.h}`} preserveAspectRatio="xMidYMid meet" role="img" aria-label={`${f.building} ${floorLabel(f.floor)} 도면에서 ${title} 위치`}>
        <defs>{ARROW_DEFS}</defs>
        {bg && f.hasBg && <image href={props.bgUrl(f.id, f.bgRev)} x={bg.x} y={bg.y} width={bg.w} height={bg.h} opacity={Math.min(0.45, bg.opacity)} preserveAspectRatio="none" />}
        {f.doc.rooms.map((r) => (
          <RoomShape key={r.id} r={r} />
        ))}
        {f.doc.zones.map((z) => (
          <ZoneFrame key={z.id} z={z} />
        ))}
        {props.seats.map((s) => (
          <SeatGlyph
            key={s.fp.id}
            x={s.x}
            y={s.y}
            w={s.fp.w}
            h={s.fp.h}
            rot={s.fp.rot}
            label={s === next || s === cur ? s.fp.number : ''}
            className={s === next ? 'mm-next' : s === cur ? 'mm-cur' : 'mm-other'}
          />
        ))}
        {showArrow && <path d={curvePath(cur!.cx, cur!.cy, next!.cx, next!.cy)} className="arrow-path strong" stroke="#1c2330" strokeDasharray="6 4" markerEnd="url(#ah-hl)" />}
        {next && !props.stay && <circle className="mm-pulse" cx={next.cx} cy={next.cy} r={34} />}
        {pills.map((p, i) => (
          <g key={p.cls} className={`mm-pill ${p.cls}`}>
            <rect x={placed[i].x} y={placed[i].y} width={placed[i].w} height={ph} rx={ph / 2} />
            <text x={p.m.cx} y={placed[i].y + ph / 2} dominantBaseline="central" textAnchor="middle" style={{ fontSize: fs }}>
              {p.text}
            </text>
          </g>
        ))}
      </svg>
      {!all && <div className="small muted" style={{ padding: '6px 12px 10px' }}>‘층 전체’를 누르면 엘리베이터·출입구 등 층 전체 배치를 봅니다.</div>}
    </section>
  );
}
