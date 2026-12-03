/**
 * One AIS call per vessel, not per account.
 *
 * Several accounts can track the same MMSI (crew and owner, or one person with
 * two sign-ins: Lionheart, Dec 2026, was polled twice every 30 minutes). Each
 * account's scheduled check used to make its own Datalastic call. Now a
 * scheduled check first looks for a Datalastic answer for the same MMSI made
 * in the last SHARE_WINDOW_MINUTES for another account's vessel record, and
 * uses that.
 *
 * - Only real provider calls are shared (api_source 'datalastic'); a reused
 *   answer is logged as 'datalastic_shared' and is never shared again, so data
 *   can't age by being passed along.
 * - The window is under the 30-minute underway poll, so a vessel's own checks
 *   never reuse an answer as old as its previous check.
 * - The provider's fix time travels with the data, so the stale AIS guard
 *   judges a shared answer exactly as it would a fresh one.
 * - Manual checks from the app always call the provider.
 */

import { and, desc, eq, gt, ne } from 'drizzle-orm';
import * as schema from '../db/schema.js';
import type { App } from '../index.js';

export const SHARE_WINDOW_MINUTES = 25;
export const SHARED_API_SOURCE = 'datalastic_shared';

export type SharedRow = {
  vessel_id: string;
  response_body: string | null;
  created_at: Date;
};

/** The provider answer stored in a debug log row, with dates revived; null if unusable. */
export function parseSharedResponse<T extends { latitude: number | null; longitude: number | null; error: string | null }>(
  row: SharedRow,
  now: Date,
): (T & { timestamp: Date | null }) | null {
  if (!row.response_body) return null;
  const ageMs = now.getTime() - row.created_at.getTime();
  if (ageMs < 0 || ageMs > SHARE_WINDOW_MINUTES * 60_000) return null;
  let data: any;
  try {
    data = JSON.parse(row.response_body);
  } catch {
    return null;
  }
  if (!data || data.error || typeof data.latitude !== 'number' || typeof data.longitude !== 'number') return null;
  const ts = data.timestamp ? new Date(data.timestamp) : null;
  return { ...data, timestamp: ts && !isNaN(ts.getTime()) ? ts : null };
}

/** A recent Datalastic answer for this MMSI made for another vessel record, or null. Never throws. */
export async function findSharedAISResponse<T extends { latitude: number | null; longitude: number | null; error: string | null }>(
  app: App,
  mmsi: string,
  vesselId: string,
  now: Date = new Date(),
): Promise<{ data: T & { timestamp: Date | null }; fromVesselId: string; ageMinutes: number } | null> {
  try {
    const since = new Date(now.getTime() - SHARE_WINDOW_MINUTES * 60_000);
    const [row] = await app.db
      .select({
        vessel_id: schema.ais_debug_logs.vessel_id,
        response_body: schema.ais_debug_logs.response_body,
        created_at: schema.ais_debug_logs.created_at,
      })
      .from(schema.ais_debug_logs)
      .where(and(
        eq(schema.ais_debug_logs.mmsi, mmsi),
        ne(schema.ais_debug_logs.vessel_id, vesselId),
        eq(schema.ais_debug_logs.api_source, 'datalastic'),
        eq(schema.ais_debug_logs.response_status, '200'),
        gt(schema.ais_debug_logs.created_at, since),
      ))
      .orderBy(desc(schema.ais_debug_logs.created_at))
      .limit(1);
    if (!row) return null;
    const data = parseSharedResponse<T>(row as SharedRow, now);
    if (!data) return null;
    return { data, fromVesselId: row.vessel_id, ageMinutes: Math.round((now.getTime() - row.created_at.getTime()) / 60_000) };
  } catch (err) {
    app.logger.warn({ err, mmsi, vesselId }, 'Shared AIS lookup failed, calling the provider');
    return null;
  }
}
