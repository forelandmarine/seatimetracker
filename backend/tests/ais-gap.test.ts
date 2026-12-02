import { describe, test, expect } from "bun:test";
import {
  passageAcrossGap,
  subtractIntervals,
  positionAt,
  gapNote,
  GAP_NOTE_PREFIX,
  type GapFix,
} from "../src/utils/aisGap";

const t = (iso: string) => new Date(iso);
const H = 3_600_000;

describe("passageAcrossGap: real prod gaps", () => {
  test("Atlantic crossing, silent 3.5 days, underway at both ends: the whole gap is passage", () => {
    // 5c45ac73, Nov 2026: last fix 11 Nov 20:59 at 10 kn, next 15 Nov 08:33 at 10.3 kn, 872 nm west.
    const last: GapFix = { time: t("2026-11-11T20:59:00Z"), latitude: 21.178841, longitude: -23.594757, speedKnots: 10 };
    const next: GapFix = { time: t("2026-11-15T08:33:00Z"), latitude: 20.729357, longitude: -39.146965, speedKnots: 10.3 };
    const v = passageAcrossGap(last, next);
    expect(v.reason).toBeNull();
    expect(v.passage!.kind).toBe("crossing");
    expect(v.passage!.start).toEqual(last.time);
    expect(v.passage!.end).toEqual(next.time);
    expect(Math.round(v.passage!.distanceNm)).toBe(872);
    expect(v.passage!.speedKnots).toBeCloseTo(10.4, 1);
  });

  test("NOSTROMO: stopped in Malta, next seen underway 150 nm off: departure estimated at 12.1 kn", () => {
    const last: GapFix = { time: t("2026-11-07T05:39:42Z"), latitude: 35.877392, longitude: 14.499732, speedKnots: 0 };
    const next: GapFix = { time: t("2026-11-12T07:11:00Z"), latitude: 37.14164, longitude: 11.811811, speedKnots: 12.1 };
    const v = passageAcrossGap(last, next);
    expect(v.passage!.kind).toBe("departure");
    expect(v.passage!.end).toEqual(next.time);
    // 150.28 nm / 12.1 kn = 12.42 h before 07:11: about 18:46 on 11 Nov
    expect(v.passage!.start.toISOString().slice(0, 16)).toBe("2026-11-11T18:45");
  });

  test("underway before the gap, stopped after: arrival estimated at the last reported speed", () => {
    // d5f01d2c, June 2026: 17.1 kn, then 5.4 days later stopped about 1,170 nm on.
    const last: GapFix = { time: t("2026-06-12T23:47:00Z"), latitude: 36.0, longitude: -5.0, speedKnots: 17.1 };
    const next: GapFix = { time: t("2026-06-18T08:28:00Z"), latitude: 28.0, longitude: -28.0, speedKnots: 0.1 };
    const v = passageAcrossGap(last, next);
    expect(v.passage!.kind).toBe("arrival");
    expect(v.passage!.start).toEqual(last.time);
    const legH = v.passage!.distanceNm / 17.1;
    expect(v.passage!.end.getTime()).toBeCloseTo(last.time.getTime() + legH * H, -3);
    expect(v.passage!.end < next.time).toBe(true);
  });

  test("an ordinary departure between two 6 h stationary checks is left to the live tracker", () => {
    // 189ca673, 21 Aug 2026: 0 kn at 17:17, 14.3 kn 55 nm off at 23:17.
    const v = passageAcrossGap(
      { time: t("2026-08-21T17:17:00Z"), latitude: 36.0, longitude: 14.5, speedKnots: 0 },
      { time: t("2026-08-21T23:17:00Z"), latitude: 36.5, longitude: 13.5, speedKnots: 14.3 }
    );
    expect(v.passage).toBeNull();
    expect(v.reason).toContain("left to the live tracker");
  });

  test("arrival after a day of silence is estimated (a5f3bb9f, Jul 2026: 12.8 kn, then stopped 259 nm on)", () => {
    const v = passageAcrossGap(
      { time: t("2026-07-23T17:05:00Z"), latitude: 39.0, longitude: 3.0, speedKnots: 12.8 },
      { time: t("2026-07-24T16:59:00Z"), latitude: 41.3, longitude: 6.9, speedKnots: 0 }
    );
    expect(v.passage!.kind).toBe("arrival");
    expect(v.passage!.end < t("2026-07-24T16:59:00Z")).toBe(true);
  });

  test("stopped at both ends (in port with AIS off, or moved by road): nothing", () => {
    // 189ca673, Apr-May 2026: 0 kn, 18 days, 0 kn 280 nm away.
    const v = passageAcrossGap(
      { time: t("2026-04-15T17:56:00Z"), latitude: 36.0, longitude: 14.5, speedKnots: 0 },
      { time: t("2026-05-03T14:26:00Z"), latitude: 38.1, longitude: 10.0, speedKnots: 0 }
    );
    expect(v.passage).toBeNull();
    expect(v.reason).toBe("stopped at both ends");
  });

  test("a sailing yacht beating to windward (straight-line average 40% of its speed) is still a crossing", () => {
    // 3 days at 7 kn through the water, 200 nm made good: 2.8 kn straight-line average.
    const v = passageAcrossGap(
      { time: t("2026-12-01T00:00:00Z"), latitude: 14.0, longitude: -30.0, speedKnots: 7 },
      { time: t("2026-12-04T00:00:00Z"), latitude: 14.0, longitude: -33.43, speedKnots: 7 }
    );
    expect(v.passage?.kind).toBe("crossing");
    expect(v.passage!.speedKnots).toBeLessThan(0.45 * 7);
  });

  test("underway at both ends but far too slow on average: it stopped somewhere, nothing", () => {
    const v = passageAcrossGap(
      { time: t("2026-08-01T00:00:00Z"), latitude: 40.0, longitude: 0.0, speedKnots: 10 },
      { time: t("2026-08-08T00:00:00Z"), latitude: 40.0, longitude: 3.0, speedKnots: 10 }
    );
    expect(v.passage).toBeNull();
    expect(v.reason).toContain("stopped somewhere");
  });

  test("short hops and short gaps are left to the live tracker", () => {
    // 0aa9b7fd, Aug 2026: 53 h gap but only 33 nm.
    const shortHop = passageAcrossGap(
      { time: t("2026-08-28T09:18:00Z"), latitude: 43.5, longitude: 7.0, speedKnots: 10.1 },
      { time: t("2026-08-30T14:09:00Z"), latitude: 43.6, longitude: 7.75, speedKnots: 18.2 }
    );
    expect(shortHop.passage).toBeNull();
    const shortGap = passageAcrossGap(
      { time: t("2026-11-26T12:00:00Z"), latitude: 25.0, longitude: -79.0, speedKnots: 10 },
      { time: t("2026-11-26T13:30:00Z"), latitude: 25.2, longitude: -79.2, speedKnots: 10 }
    );
    expect(shortGap.passage).toBeNull();
  });

  test("implausible speed over the gap is bad data, not a passage", () => {
    const v = passageAcrossGap(
      { time: t("2026-10-01T00:00:00Z"), latitude: 10.0, longitude: 0.0, speedKnots: 12 },
      { time: t("2026-10-01T06:00:00Z"), latitude: 10.0, longitude: 10.0, speedKnots: 12 }
    );
    expect(v.passage).toBeNull();
    expect(v.reason).toContain("implausible");
  });
});

describe("subtractIntervals: never overlap the user's own entries", () => {
  const piece = { start: t("2026-11-11T21:00:00Z"), end: t("2026-11-15T08:30:00Z") };

  test("a manual entry covering the whole gap leaves nothing", () => {
    expect(subtractIntervals(piece, [{ start: t("2026-11-11T00:00:00Z"), end: t("2026-11-21T19:40:00Z") }])).toEqual([]);
  });

  test("an entry in the middle splits the gap; the previous passage trims the start", () => {
    const free = subtractIntervals(piece, [
      { start: t("2026-11-11T12:00:00Z"), end: t("2026-11-11T22:43:00Z") },
      { start: t("2026-11-13T00:00:00Z"), end: t("2026-11-13T12:00:00Z") },
    ]);
    expect(free).toEqual([
      { start: t("2026-11-11T22:43:00Z"), end: t("2026-11-13T00:00:00Z") },
      { start: t("2026-11-13T12:00:00Z"), end: t("2026-11-15T08:30:00Z") },
    ]);
  });

  test("slivers under 10 minutes are dropped", () => {
    expect(subtractIntervals(piece, [{ start: t("2026-11-11T21:05:00Z"), end: t("2026-11-15T08:25:00Z") }])).toEqual([]);
  });
});

describe("positionAt and the note", () => {
  const p = {
    kind: "crossing" as const,
    start: t("2026-01-01T00:00:00Z"),
    end: t("2026-01-03T00:00:00Z"),
    startLatitude: -17.0,
    startLongitude: 178.0,
    endLatitude: -19.0,
    endLongitude: -176.0,
    distanceNm: 360,
    speedKnots: 7.5,
  };

  test("interpolates across the antimeridian the short way", () => {
    const mid = positionAt(p, t("2026-01-02T00:00:00Z"));
    expect(mid.latitude).toBeCloseTo(-18.0, 6);
    expect(mid.longitude).toBeCloseTo(-179.0, 6);
  });

  test("note says what happened, with no em dashes", () => {
    const n = gapNote(p, p.start, p.end);
    expect(n.startsWith(GAP_NOTE_PREFIX)).toBe(true);
    expect(n).toContain("underway at both ends");
    expect(n).not.toContain("—");
  });
});

describe("gapWindowAction: the two hours after a crossing reappears", () => {
  const { gapWindowAction } = require("../src/utils/aisGap");
  const base = {
    lookBackAtGapStart: true,
    entryEnd: t("2026-11-15T08:54:00Z"), // gap entry ran to the reappearance check
    previousCheckTime: t("2026-11-15T08:54:00Z"),
    currentIsFresh: true,
    currentSpeedKnots: 10.5,
  };

  test("fresh underway check while the look-back still sits on the pre-gap position: extend the gap entry", () => {
    expect(gapWindowAction(base)).toBe("extend");
  });

  test("look-back has moved past the gap: the live tracker takes over", () => {
    expect(gapWindowAction({ ...base, lookBackAtGapStart: false })).toBe("none");
  });

  test("stale or stopped check inside the window: neither extend nor let the look-back see the jump", () => {
    expect(gapWindowAction({ ...base, currentIsFresh: false })).toBe("skip");
    expect(gapWindowAction({ ...base, currentSpeedKnots: 0.4 })).toBe("skip");
  });

  test("an estimated arrival (entry ended before the last check) is never stretched", () => {
    expect(gapWindowAction({ ...base, entryEnd: t("2026-11-15T03:00:00Z") })).toBe("skip");
  });
});
