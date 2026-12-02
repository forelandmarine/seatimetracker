/**
 * Stale AIS guard.
 *
 * Datalastic (like every AIS provider) answers with the vessel's last known
 * position, however old. When a vessel leaves receiver coverage, or switches
 * its transponder off, the answer freezes: same position, same speed, same
 * timestamp, on every call. A vessel last heard doing 12 knots then looks
 * permanently underway, so the scheduler polls it at the 30-minute underway
 * rate for as long as the silence lasts (NOSTROMO, MMSI 235071349: frozen at
 * 37.141640, 11.811811, 12.1 kn from 12 Nov 2026, about 46 calls a day).
 *
 * A reported speed only says the vessel is moving if the fix is recent. This
 * module decides whether it is, from two signals:
 *
 * 1. Fix age: the AIS message timestamp the provider returns. Live fixes in
 *    coverage are minutes old (sparse coverage: up to about 50 minutes).
 * 2. Frozen position, only when the provider sent no fix time: the same
 *    position on consecutive checks while each one reports underway speed,
 *    over a span no moving vessel could sit still for. A repeated position is
 *    not stale by itself: in prod (Nov 2026) an Atlantic crossing got the
 *    identical position at 9.6 kn for 1.5 h with fix times 4 to 8 minutes old.
 *    So when a fix time exists, it alone decides.
 *
 * Only a reported speed over 2 kn is ever judged. A vessel at anchor, moored or
 * loitering below 2 kn is untouched, as is one loitering faster on a position
 * that keeps changing with a fresh fix.
 *
 * A stale vessel is polled at a reduced rate rather than the stationary one at
 * first, because a vessel out of coverage mid-crossing reappears hours later
 * and the passage should pick it up promptly. Once the silence passes a day it
 * drops to the stationary rate.
 *
 * What is stored does not change: ais_checks keeps is_moving as the provider
 * reported it. Passage rules downstream read a not-moving check as a stop, and
 * a crossing that went out of coverage must not be split into two entries when
 * the vessel reappears.
 */

import { desc, eq } from 'drizzle-orm';
import * as schema from '../db/schema.js';
import type { App } from '../index.js';

const HOUR_MS = 3_600_000;

/** Same threshold the AIS fetchers use to set `is_moving`. */
export const MOVING_SPEED_KNOTS = 2;

/** A fix older than this says nothing about whether the vessel is moving now. */
export const STALE_FIX_HOURS = 2;

/** Identical positions, each at underway speed, on at least this many earlier checks... */
export const FROZEN_MIN_PRIOR_CHECKS = 2;
/** ...spanning at least this long (2 kn for 45 minutes is 1.5 nm: no vessel stays put). */
export const FROZEN_MIN_SPAN_MINUTES = 45;
/** Positions this close are "the same" (about 1 m: AIS reports to 1/10000 minute). */
export const SAME_POSITION_DEGREES = 0.00001;

/** Poll interval while the data is stale but recent enough that the vessel may reappear soon. */
export const STALE_POLL_HOURS = 2;
/** After this long without a fresh fix... */
export const DEAD_AFTER_HOURS = 24;
/** ...poll at the stationary rate. */
export const DEAD_POLL_HOURS = 6;

/** How many earlier checks the frozen-position test looks back over. */
export const PRIOR_CHECKS_LIMIT = 50;

export type PriorCheck = {
  check_time: Date;
  latitude: string | number | null;
  longitude: string | number | null;
  speed_knots: string | number | null;
};

export type FixFreshness = {
  /** True when the vessel reports underway speed but the fix can't be trusted as current. */
  stale: boolean;
  reason: 'fix_age' | 'frozen_position' | null;
  /** Best estimate of the last time the position actually changed. */
  staleSince: Date | null;
  /** Stale for longer than DEAD_AFTER_HOURS. */
  dead: boolean;
  /** Poll interval to use while stale; null when the fix is fresh. */
  pollHours: number | null;
  /**
   * The position is the one the newest earlier check already had. A stale fix
   * with a new position (a late fix: real movement, reported late) still
   * carries passage information and must not be skipped.
   */
  samePositionAsLastCheck: boolean;
};

const fresh = (samePositionAsLastCheck: boolean): FixFreshness => ({
  stale: false, reason: null, staleSince: null, dead: false, pollHours: null, samePositionAsLastCheck,
});

const samePosition = (c: PriorCheck, latitude: number, longitude: number): boolean => {
  const lat = num(c.latitude);
  const lon = num(c.longitude);
  return (
    lat !== null && lon !== null &&
    Math.abs(lat - latitude) <= SAME_POSITION_DEGREES &&
    Math.abs(lon - longitude) <= SAME_POSITION_DEGREES
  );
};

const num = (v: string | number | null | undefined): number | null => {
  if (v === null || v === undefined) return null;
  const n = typeof v === 'number' ? v : parseFloat(v);
  return isNaN(n) ? null : n;
};

/**
 * Decide whether a fix that reports the vessel underway is stale.
 * `fixTime` is the provider's fix time, or null when it sent none.
 * `priorChecks` are this vessel's earlier checks (any order), not including this one.
 */
export function assessFixFreshness(params: {
  now: Date;
  speedKnots: number | null;
  latitude: number | null;
  longitude: number | null;
  fixTime: Date | null;
  priorChecks: PriorCheck[];
}): FixFreshness {
  const { now, speedKnots, latitude, longitude, fixTime, priorChecks } = params;
  const newestFirst = [...priorChecks].sort((a, b) => b.check_time.getTime() - a.check_time.getTime());
  const samePositionAsLastCheck =
    latitude !== null && longitude !== null && newestFirst.length > 0 &&
    samePosition(newestFirst[0], latitude, longitude);

  // Only a vessel that looks underway can be wrongly underway. A stopped one is
  // already polled at the slow rate and never opens a passage.
  if (speedKnots === null || !(speedKnots > MOVING_SPEED_KNOTS)) return fresh(samePositionAsLastCheck);

  const candidates: Array<{ reason: 'fix_age' | 'frozen_position'; since: Date }> = [];

  // 1. Fix age (a timestamp in the future is a provider clock error: ignore it).
  if (fixTime && !isNaN(fixTime.getTime())) {
    const ageMs = now.getTime() - fixTime.getTime();
    if (ageMs >= STALE_FIX_HOURS * HOUR_MS) candidates.push({ reason: 'fix_age', since: fixTime });
  }

  // 2. Frozen position, only without a fix time: walk back through the newest
  // checks while each one sits on this position at underway speed.
  if (!fixTime && latitude !== null && longitude !== null) {
    let oldestSame: Date | null = null;
    let run = 0;
    for (const c of newestFirst) {
      const spd = num(c.speed_knots);
      if (!samePosition(c, latitude, longitude) || spd === null || !(spd > MOVING_SPEED_KNOTS)) break;
      run++;
      oldestSame = c.check_time;
    }
    if (
      oldestSame &&
      run >= FROZEN_MIN_PRIOR_CHECKS &&
      now.getTime() - oldestSame.getTime() >= FROZEN_MIN_SPAN_MINUTES * 60_000
    ) {
      candidates.push({ reason: 'frozen_position', since: oldestSame });
    }
  }

  if (candidates.length === 0) return fresh(samePositionAsLastCheck);

  const best = candidates[0];
  const dead = now.getTime() - best.since.getTime() >= DEAD_AFTER_HOURS * HOUR_MS;
  return {
    stale: true,
    reason: best.reason,
    staleSince: best.since,
    dead,
    pollHours: dead ? DEAD_POLL_HOURS : STALE_POLL_HOURS,
    samePositionAsLastCheck,
  };
}

/** The vessel's newest earlier checks, for the frozen-position test. Never throws. */
export async function loadPriorChecks(app: App, vesselId: string): Promise<PriorCheck[]> {
  try {
    return await app.db
      .select({
        check_time: schema.ais_checks.check_time,
        latitude: schema.ais_checks.latitude,
        longitude: schema.ais_checks.longitude,
        speed_knots: schema.ais_checks.speed_knots,
      })
      .from(schema.ais_checks)
      .where(eq(schema.ais_checks.vessel_id, vesselId))
      .orderBy(desc(schema.ais_checks.check_time))
      .limit(PRIOR_CHECKS_LIMIT);
  } catch (err) {
    app.logger.warn({ err, vesselId }, 'Stale AIS guard: could not load earlier checks, using fix age only');
    return [];
  }
}
