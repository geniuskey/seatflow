import { memo } from 'react';
import type { FpRoom, FpZone } from '../../../shared/floorplan.ts';

/** 책상과 의자. rot 0이면 의자가 아래쪽(위를 보고 앉음). 글자는 회전하지 않는다 */
export const SeatGlyph = memo(function SeatGlyph(props: {
  x: number;
  y: number;
  w: number;
  h: number;
  rot: number;
  label: string;
  sub?: string;
  className?: string;
  id?: string;
  type?: string;
  drop?: string;
  seatKey?: string;
  title?: string;
}) {
  const { x, y, w, h, rot } = props;
  const cx = x + w / 2;
  const cy = y + h / 2;
  const cw = Math.min(w * 0.55, 22);
  return (
    <g className={`seat-g ${props.className ?? ''}`} data-id={props.id} data-type={props.type} data-drop={props.drop} data-seat={props.seatKey}>
      {props.title && <title>{props.title}</title>}
      <g transform={rot ? `rotate(${rot} ${cx} ${cy})` : undefined}>
        <rect className="seat-chair" x={cx - cw / 2} y={y + h + 1.5} width={cw} height={6} rx={3} />
        <rect className="seat-desk" x={x} y={y} width={w} height={h} rx={3} />
      </g>
      {props.sub && (
        <text className="seat-sub" x={x + 3} y={y + 8}>
          {props.sub}
        </text>
      )}
      <text className="seat-label" x={cx} y={props.sub ? cy + 3.5 : cy} dominantBaseline="central" textAnchor="middle">
        {props.label}
      </text>
    </g>
  );
});

export function ZoneFrame(props: { z: FpZone; className?: string; id?: string; dim?: boolean; showLabel?: boolean }) {
  const { z } = props;
  return (
    <g className={`zone-g ${props.className ?? ''}`} data-id={props.id} data-type={props.id ? 'zone' : undefined} opacity={props.dim ? 0.35 : 1}>
      <rect className="zone-rect" x={z.x} y={z.y} width={z.w} height={z.h} rx={8} style={{ stroke: z.color, fill: z.color }} />
      {props.showLabel !== false && (
        <text className="zone-label" x={z.x + 12} y={z.y + 24} style={{ fill: z.color }}>
          {z.name || '(이름 없음)'}
        </text>
      )}
    </g>
  );
}

export function RoomShape(props: { r: FpRoom; className?: string; id?: string }) {
  const { r } = props;
  return (
    <g className={`room-g ${props.className ?? ''}`} data-id={props.id} data-type={props.id ? 'room' : undefined}>
      <rect className="room-rect" x={r.x} y={r.y} width={r.w} height={r.h} rx={4} />
      <text className="room-label" x={r.x + r.w / 2} y={r.y + r.h / 2} dominantBaseline="central" textAnchor="middle">
        {r.name}
      </text>
    </g>
  );
}

/** 이름이 좌석 폭을 넘지 않게 줄인다 */
export function shortName(name: string, max = 4): string {
  const s = name.trim();
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

/** 화살표 색. 화살촉은 색마다 따로 둔다 */
export const ARROW_COLORS: Record<string, string> = {
  move: '#2f5bea',
  hl: '#1c2330',
  faint: '#b4bbc7',
  stage: '#6b45c8',
  info: '#0f6f8a',
  late: '#c4321f',
  d1: '#257de0',
  d2: '#f47230',
  d3: '#00b894',
};

export const ARROW_DEFS = (
  <>
    {Object.entries(ARROW_COLORS).map(([k, c]) => (
      <marker key={k} id={`ah-${k}`} viewBox="0 0 10 10" refX="8" refY="5" markerWidth="5" markerHeight="5" orient="auto-start-reverse">
        <path d="M 0 0 L 10 5 L 0 10 z" fill={c} />
      </marker>
    ))}
    <pattern id="hatch" width="6" height="6" patternUnits="userSpaceOnUse" patternTransform="rotate(45)">
      <rect width="6" height="6" fill="#fff" />
      <line x1="0" y1="0" x2="0" y2="6" stroke="#d5dae2" strokeWidth="2" />
    </pattern>
  </>
);

/** 두 점을 잇는 완만한 곡선 */
export function curvePath(x1: number, y1: number, x2: number, y2: number, bend = 0.18): string {
  const dx = x2 - x1;
  const dy = y2 - y1;
  const len = Math.hypot(dx, dy) || 1;
  const off = Math.min(140, len * bend);
  const mx = (x1 + x2) / 2 - (dy / len) * off;
  const my = (y1 + y2) / 2 + (dx / len) * off;
  return `M ${x1} ${y1} Q ${mx} ${my} ${x2} ${y2}`;
}
