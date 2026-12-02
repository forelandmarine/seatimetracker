/**
 * Passages across an AIS gap.
 *
 * Out of receiver coverage (an ocean crossing, mostly) the AIS provider keeps
 * returning the vessel's last fix until a new one arrives, sometimes days later.
 * The live tracker compares positions two hours apart, so the gap itself is never
 * logged: on reappearance it compares the new fix with the frozen one, and a jump
 * of hundreds of miles is thrown out as bad data (prod, Nov 2026: an Atlantic
 * crossing silent for 3.5 days, 872 nm, logged nothing).
 *
 * This module decides what the gap was, from the last fix before it and the first
 * fix after it:
 *
 * - crossing: underway at both ends, and the average speed over the gap is at
 *   least half the reported speed, so the vessel kept going. The whole gap is
 *   logged, last fix to new fix.
 * - arrival: underway at the last fix, stopped at the new one. Logged from the
 *   last fix to an arrival estimated at the last reported speed. The estimate
 *   uses the straight-line distance, so for a sailing yacht (longer track) it is
 *   early, and a departure estimate late: the note asks the user to check it.
 * - departure: stopped at the last fix, underway at the new one. Logged from a
 *   departure estimated at the new speed to the new fix.
 *   Both only after a silence of ESTIMATED_LEG_MIN_GAP_HOURS or more.
 * - stopped at both ends, or an average speed that doesn't fit: nothing. A vessel
 *   lying in port with its AIS off must not collect sea time.
 *
 * A gap is logged as one entry (sea days are counted per calendar date from a
 * timed entry's hours, so a multi-day entry counts correctly), minus any time the
 * user already has an entry for.
 *
 * Pure functions only (no database, no network).
 */

import { calculateDistanceNauticalMiles } from './seaTime.js';

const HOUR_MS = 3_600_000;

/** Same threshold the AIS fetchers use to set `is_moving`. */
export const MOVING_SPEED_KNOTS = 2;
/** Shorter gaps are normal reporting cadence; the live tracker copes with them. */
export const GAP_MIN_HOURS = 2;
/**
 * Arrivals and departures are only estimated across a gap this long. A stopped
 * vessel is checked every 6 hours, so an ordinary departure from port often falls
 * between two checks; the live tracker logs those as it always has. Only a vessel
 * silent for three missed checks or more is treated as out of coverage.
 */
export const ESTIMATED_LEG_MIN_GAP_HOURS = 18;
/** Shorter jumps are left to the live tracker. */
export const GAP_MIN_NM = 50;
/**
 * A crossing's straight-line average over the gap must be at least this share of
 * its reported speed. Low on purpose: a sailing yacht beating to windward makes
 * good about half its speed over ground or less, and no passage is a straight
 * line. A vessel that lay in port for days during the gap still falls far below
 * (prod: 1.6 kn against 15 kn reported).
 */
export const CROSSING_MIN_SPEED_RATIO = 0.3;
/** Faster than this over the gap is bad data, not a passage. */
export const MAX_GAP_KNOTS = 40;
/** Pieces shorter than this (left over after existing entries) are not worth an entry. */
export const MIN_PIECE_MINUTES = 10;

export type GapFix = {
  time: Date;
  latitude: number;
  longitude: number;
  speedKnots: number | null;
};

export type GapKind = 'crossing' | 'arrival' | 'departure';

export type GapPassage = {
  kind: GapKind;
  start: Date;
  end: Date;
  startLatitude: number;
  startLongitude: number;
  endLatitude: number;
  endLongitude: number;
  distanceNm: number;
  /** Average speed over the logged passage. */
  speedKnots: number;
};

export type GapVerdict =
  | { passage: GapPassage; reason: null }
  | { passage: null; reason: string };

const moving = (s: number | null) => s !== null && s > MOVING_SPEED_KNOTS;
const round2 = (n: number) => Math.round(n * 100) / 100;

/** What the vessel did between `last` (the fix before the gap) and `next` (the first after it). */
export function passageAcrossGap(last: GapFix, next: GapFix): GapVerdict {
  const gapHours = (next.time.getTime() - last.time.getTime()) / HOUR_MS;
  if (!(gapHours >= GAP_MIN_HOURS)) return { passage: null, reason: `gap ${round2(gapHours)} h is under ${GAP_MIN_HOURS} h` };

  const distanceNm = calculateDistanceNauticalMiles(last.latitude, last.longitude, next.latitude, next.longitude);
  if (distanceNm < GAP_MIN_NM) return { passage: null, reason: `moved ${distanceNm} nm, under ${GAP_MIN_NM} nm` };
  if (distanceNm / gapHours > MAX_GAP_KNOTS) {
    return { passage: null, reason: `${round2(distanceNm / gapHours)} kn over the gap is implausible` };
  }

  const base = {
    startLatitude: last.latitude,
    startLongitude: last.longitude,
    endLatitude: next.latitude,
    endLongitude: next.longitude,
    distanceNm,
  };
  const make = (kind: GapKind, start: Date, end: Date): GapVerdict => ({
    passage: { kind, start, end, ...base, speedKnots: round2(distanceNm / ((end.getTime() - start.getTime()) / HOUR_MS)) },
    reason: null,
  });

  if (moving(last.speedKnots) && moving(next.speedKnots)) {
    const reported = (last.speedKnots! + next.speedKnots!) / 2;
    const average = distanceNm / gapHours;
    if (average < CROSSING_MIN_SPEED_RATIO * reported) {
      return { passage: null, reason: `averaged ${round2(average)} kn against ${round2(reported)} kn reported: it stopped somewhere` };
    }
    return make('crossing', last.time, next.time);
  }

  if (gapHours < ESTIMATED_LEG_MIN_GAP_HOURS) {
    return { passage: null, reason: `stopped at one end and silent under ${ESTIMATED_LEG_MIN_GAP_HOURS} h: left to the live tracker` };
  }

  if (moving(last.speedKnots)) {
    const legHours = distanceNm / last.speedKnots!;
    if (legHours > gapHours) return { passage: null, reason: 'arrival leg longer than the gap' };
    return make('arrival', last.time, new Date(last.time.getTime() + legHours * HOUR_MS));
  }

  if (moving(next.speedKnots)) {
    const legHours = distanceNm / next.speedKnots!;
    if (legHours > gapHours) return { passage: null, reason: 'departure leg longer than the gap' };
    return make('departure', new Date(next.time.getTime() - legHours * HOUR_MS), next.time);
  }

  return { passage: null, reason: 'stopped at both ends' };
}


export type Interval = { start: Date; end: Date };

/** The parts of `piece` not covered by any of `taken`, dropping slivers under MIN_PIECE_MINUTES. */
export function subtractIntervals(piece: Interval, taken: Interval[]): Interval[] {
  let free: Interval[] = [piece];
  for (const t of taken) {
    const next: Interval[] = [];
    for (const f of free) {
      if (t.end <= f.start || t.start >= f.end) {
        next.push(f);
        continue;
      }
      if (t.start > f.start) next.push({ start: f.start, end: t.start });
      if (t.end < f.end) next.push({ start: t.end, end: f.end });
    }
    free = next;
  }
  return free.filter((f) => f.end.getTime() - f.start.getTime() >= MIN_PIECE_MINUTES * 60_000);
}

/** Position along the passage at `time`, assuming a steady track (good enough for a day's start and end). */
export function positionAt(p: GapPassage, time: Date): { latitude: number; longitude: number } {
  const span = p.end.getTime() - p.start.getTime();
  const f = span > 0 ? Math.min(1, Math.max(0, (time.getTime() - p.start.getTime()) / span)) : 0;
  let dLon = p.endLongitude - p.startLongitude;
  if (dLon > 180) dLon -= 360;
  if (dLon < -180) dLon += 360;
  let lon = p.startLongitude + dLon * f;
  if (lon > 180) lon -= 360;
  if (lon < -180) lon += 360;
  return {
    latitude: Math.round((p.startLatitude + (p.endLatitude - p.startLatitude) * f) * 1e6) / 1e6,
    longitude: Math.round(lon * 1e6) / 1e6,
  };
}

/**
 * Just after a logged gap, the live tracker's two-hour look-back still lands on
 * the pre-gap position and would see the whole gap as one jump. Until it moves
 * past, the gap entry carries the passage: 'none' when the look-back is clear of
 * the gap, 'extend' to run the gap entry to this check (it ran to the previous
 * check, and this one is a fresh underway fix), otherwise 'skip'.
 */
export function gapWindowAction(params: {
  lookBackAtGapStart: boolean;
  entryEnd: Date;
  previousCheckTime: Date;
  currentIsFresh: boolean;
  currentSpeedKnots: number | null;
}): 'none' | 'skip' | 'extend' {
  const { lookBackAtGapStart, entryEnd, previousCheckTime, currentIsFresh, currentSpeedKnots } = params;
  if (!lookBackAtGapStart) return 'none';
  const live = entryEnd.getTime() >= previousCheckTime.getTime();
  return live && currentIsFresh && moving(currentSpeedKnots) ? 'extend' : 'skip';
}

/** Every gap entry's note starts with this; the scheduler finds its gap entries by it. */
export const GAP_NOTE_PREFIX = 'No AIS position received from ';

/** Human note for an entry logged across a gap. No em dashes: users read these. */
export function gapNote(p: GapPassage, gapStart: Date, gapEnd: Date): string {
  const t = (d: Date) => d.toISOString().slice(0, 16).replace('T', ' ');
  const head = `${GAP_NOTE_PREFIX}${t(gapStart)} to ${t(gapEnd)} UTC (out of coverage). `;
  if (p.kind === 'crossing') {
    return head + `The vessel was underway at both ends and made at least ${p.distanceNm} nm in a straight line (${p.speedKnots} kn), so the whole gap is logged as passage.`;
  }
  if (p.kind === 'arrival') {
    return head + `The vessel was underway before it and stopped after it; arrival estimated from its last reported speed over the straight-line distance (${p.speedKnots} kn, ${p.distanceNm} nm), which is early if it sailed a longer track. Check the end time.`;
  }
  return head + `The vessel was stopped before it and underway after it; departure estimated from its reported speed over the straight-line distance (${p.speedKnots} kn, ${p.distanceNm} nm), which is late if it sailed a longer track. Check the start time.`;
}
