import type { Interval, TimeWindow } from './types.ts';

export const MINUTE = 60_000;

const fmtCache = new Map<string, Intl.DateTimeFormat>();
function partsFormatter(tz: string): Intl.DateTimeFormat {
  let f = fmtCache.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', {
      timeZone: tz,
      hourCycle: 'h23',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    });
    fmtCache.set(tz, f);
  }
  return f;
}

interface WallParts {
  y: number;
  mo: number;
  d: number;
  h: number;
  mi: number;
  s: number;
}

function wallParts(ms: number, tz: string): WallParts {
  const out: Record<string, number> = {};
  for (const p of partsFormatter(tz).formatToParts(new Date(ms))) {
    if (p.type !== 'literal') out[p.type] = Number(p.value);
  }
  return { y: out.year, mo: out.month, d: out.day, h: out.hour % 24, mi: out.minute, s: out.second };
}

/** tz의 UTC 오프셋(ms). 현지 = UTC + offset */
function tzOffset(ms: number, tz: string): number {
  const p = wallParts(ms, tz);
  const asUtc = Date.UTC(p.y, p.mo - 1, p.d, p.h, p.mi, p.s);
  return asUtc - Math.floor(ms / 1000) * 1000;
}

const LOCAL_RE = /^(\d{4})-(\d{1,2})-(\d{1,2})[T ](\d{1,2}):(\d{2})$/;

export function isLocalDateTime(s: string): boolean {
  return LOCAL_RE.test(s.trim());
}

/** 'YYYY-MM-DDTHH:mm' (프로젝트 시간대 기준) → epoch ms */
export function localToEpoch(local: string, tz: string): number {
  const m = LOCAL_RE.exec(local.trim());
  if (!m) throw new Error(`잘못된 시각 형식: ${local}`);
  const [y, mo, d, h, mi] = m.slice(1).map(Number);
  if (mo < 1 || mo > 12 || d < 1 || d > 31 || h > 24 || mi > 59) throw new Error(`잘못된 시각: ${local}`);
  const guess = Date.UTC(y, mo - 1, d, h, mi);
  let t = guess - tzOffset(guess, tz);
  const off2 = tzOffset(t, tz);
  t = guess - off2;
  return t;
}

function pad(n: number): string {
  return String(n).padStart(2, '0');
}

export function epochToLocal(ms: number, tz: string): string {
  const p = wallParts(ms, tz);
  return `${p.y}-${pad(p.mo)}-${pad(p.d)}T${pad(p.h)}:${pad(p.mi)}`;
}

export function fmtTime(ms: number | null | undefined, tz: string): string {
  if (ms == null) return '-';
  const p = wallParts(ms, tz);
  return `${pad(p.h)}:${pad(p.mi)}`;
}

export function fmtDate(ms: number, tz: string): string {
  const p = wallParts(ms, tz);
  return `${p.y}-${pad(p.mo)}-${pad(p.d)}`;
}

export function fmtDateTime(ms: number | null | undefined, tz: string): string {
  if (ms == null) return '-';
  const p = wallParts(ms, tz);
  return `${pad(p.mo)}/${pad(p.d)} ${pad(p.h)}:${pad(p.mi)}`;
}

/** 같은 날이면 "10:00–10:15", 아니면 날짜 포함 */
export function fmtRange(start: number | null, end: number | null, tz: string, withDate = false): string {
  if (start == null) return '-';
  const s = withDate ? fmtDateTime(start, tz) : fmtTime(start, tz);
  if (end == null) return s;
  const sameDay = fmtDate(start, tz) === fmtDate(end - 1, tz);
  return `${s}–${sameDay ? fmtTime(end, tz) : fmtDateTime(end, tz)}`;
}

export function windowsToIntervals(windows: TimeWindow[], tz: string): Interval[] {
  const out: Interval[] = [];
  for (const w of windows) {
    try {
      const start = localToEpoch(w.start, tz);
      const end = localToEpoch(w.end, tz);
      if (end > start) out.push({ start, end });
    } catch {
      // 잘못된 시간대는 검증 단계에서 보고한다
    }
  }
  return mergeIntervals(out);
}

export function mergeIntervals(list: Interval[]): Interval[] {
  const sorted = [...list].sort((a, b) => a.start - b.start);
  const out: Interval[] = [];
  for (const iv of sorted) {
    const last = out[out.length - 1];
    if (last && iv.start <= last.end) last.end = Math.max(last.end, iv.end);
    else out.push({ ...iv });
  }
  return out;
}

export function overlaps(a: Interval, b: Interval): boolean {
  return a.start < b.end && b.start < a.end;
}

/** 이사 가능 시간에 포함된 날짜들 (프로젝트 시간대 기준) */
export function windowDates(windows: TimeWindow[], tz: string): string[] {
  const dates = new Set<string>();
  for (const iv of windowsToIntervals(windows, tz)) {
    for (let t = iv.start; t < iv.end; t += 60 * MINUTE) dates.add(fmtDate(t, tz));
    dates.add(fmtDate(iv.end - 1, tz));
  }
  return [...dates].sort();
}

const DATE = String.raw`(\d{4}[-./]\d{1,2}[-./]\d{1,2})`;
const TIME = String.raw`(\d{1,2}:\d{2})`;
const RANGE_SEP = String.raw`\s*(?:~|–|—|-|부터|to)\s*`;
const FULL_RE = new RegExp(String.raw`^${DATE}\s+${TIME}${RANGE_SEP}(?:${DATE}\s+)?${TIME}(?:\s*까지)?$`, 'i');
const TIME_ONLY_RE = new RegExp(String.raw`^${TIME}${RANGE_SEP}${TIME}(?:\s*까지)?$`, 'i');

function normDate(d: string): string {
  const [y, m, dd] = d.split(/[-./]/).map(Number);
  return `${y}-${pad(m)}-${pad(dd)}`;
}

function normTime(t: string): string {
  const [h, m] = t.split(':').map(Number);
  return `${pad(h)}:${pad(m)}`;
}

export interface ParsedIntervals {
  intervals: Interval[];
  errors: string[];
}

/**
 * 시간 조건 문자열을 해석한다. 여러 개는 쉼표·세미콜론·줄바꿈으로 구분한다.
 * - "2026-12-12 10:00~11:30"
 * - "2026-12-12 23:00~2026-12-13 01:00"
 * - "12:00~13:00" (날짜 생략 시 이사 가능 시간의 모든 날짜에 적용)
 */
export function parseIntervals(text: string, tz: string, windows: TimeWindow[]): ParsedIntervals {
  const intervals: Interval[] = [];
  const errors: string[] = [];
  const pieces = String(text ?? '')
    .split(/[,;\n\r]+/)
    .map((p) => p.trim())
    .filter(Boolean);
  for (const piece of pieces) {
    let m = FULL_RE.exec(piece);
    try {
      if (m) {
        const d1 = normDate(m[1]);
        const d2 = m[3] ? normDate(m[3]) : d1;
        const start = localToEpoch(`${d1}T${normTime(m[2])}`, tz);
        let end = localToEpoch(`${d2}T${normTime(m[4])}`, tz);
        if (!m[3] && end <= start) end += 24 * 60 * MINUTE; // 자정을 넘기는 경우
        if (end <= start) throw new Error('끝 시각이 시작 시각보다 빠릅니다');
        intervals.push({ start, end });
        continue;
      }
      m = TIME_ONLY_RE.exec(piece);
      if (m) {
        const dates = windowDates(windows, tz);
        if (dates.length === 0) throw new Error('날짜가 없고 이사 가능 시간도 정해지지 않았습니다');
        for (const d of dates) {
          const start = localToEpoch(`${d}T${normTime(m[1])}`, tz);
          let end = localToEpoch(`${d}T${normTime(m[2])}`, tz);
          if (end <= start) end += 24 * 60 * MINUTE;
          intervals.push({ start, end });
        }
        continue;
      }
      errors.push(`'${piece}'을(를) 해석할 수 없습니다 (예: 2026-12-12 10:00~11:00 또는 10:00~11:00)`);
    } catch (e) {
      errors.push(`'${piece}': ${(e as Error).message}`);
    }
  }
  return { intervals: mergeIntervals(intervals), errors };
}

export function formatIntervals(list: Interval[], tz: string): string {
  return list.map((iv) => `${fmtDate(iv.start, tz)} ${fmtRange(iv.start, iv.end, tz)}`).join(', ');
}
