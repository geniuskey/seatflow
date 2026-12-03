import { localToEpoch, MINUTE, overlaps, windowsToIntervals } from './time.ts';
import type { Interval, ProjectSettings, SharedResource } from './types.ts';

export type Slot = Interval;

/** 이사 가능 시간을 시간대 단위로 나눈다 */
export function buildSlots(settings: Pick<ProjectSettings, 'windows' | 'timezone' | 'slotMinutes'>): Slot[] {
  const step = Math.max(1, Math.round(settings.slotMinutes)) * MINUTE;
  const out: Slot[] = [];
  for (const iv of windowsToIntervals(settings.windows, settings.timezone)) {
    for (let t = iv.start; t + step <= iv.end; t += step) out.push({ start: t, end: t + step });
  }
  return out;
}

function capacityWindows(res: SharedResource, tz: string): (Interval & { capacity: number })[] {
  const out: (Interval & { capacity: number })[] = [];
  for (const w of res.windows) {
    try {
      const start = localToEpoch(w.start, tz);
      const end = localToEpoch(w.end, tz);
      if (end > start) out.push({ start, end, capacity: Math.max(0, Math.floor(w.capacity)) });
    } catch {
      // 잘못된 시간대는 무시
    }
  }
  return out;
}

/** 시간대에 걸친 한도 중 가장 작은 값, 없으면 기본 한도 */
export function slotCapacity(res: SharedResource, slot: Interval, tz: string): number {
  const hits = capacityWindows(res, tz).filter((w) => overlaps(w, slot));
  return hits.length ? Math.min(...hits.map((h) => h.capacity)) : Math.max(0, Math.floor(res.capacity));
}

export function resourceCaps(res: SharedResource, slots: Slot[], tz: string): number[] {
  const wins = capacityWindows(res, tz);
  const base = Math.max(0, Math.floor(res.capacity));
  return slots.map((s) => {
    let cap = Infinity;
    for (const w of wins) if (overlaps(w, s)) cap = Math.min(cap, w.capacity);
    return cap === Infinity ? base : cap;
  });
}

/** 시간대마다 직원이 이동할 수 있는지 (이동 불가 시간과 겹치지 않고, 지정 이동 시간이 있으면 그 안) */
export function allowedSlots(slots: Slot[], unavailable: Interval[], mandatory: Interval[]): boolean[] {
  return slots.map((s) => {
    if (unavailable.some((u) => overlaps(u, s))) return false;
    if (mandatory.length && !mandatory.some((m) => m.start <= s.start && s.end <= m.end)) return false;
    return true;
  });
}
