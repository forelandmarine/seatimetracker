import { describe, test, expect } from "bun:test";
import {
  assessFixFreshness,
  STALE_POLL_HOURS,
  DEAD_POLL_HOURS,
  type PriorCheck,
} from "../src/utils/aisFreshness";

const t = (iso: string) => new Date(iso);
const MIN = 60_000;

/** Checks every `stepMin` minutes from `from` up to (not including) `until`, all at one position. */
function frozenChecks(from: Date, until: Date, lat: string, lon: string, speed: string, stepMin = 31): PriorCheck[] {
  const out: PriorCheck[] = [];
  for (let ms = from.getTime(); ms < until.getTime(); ms += stepMin * MIN) {
    out.push({ check_time: new Date(ms), latitude: lat, longitude: lon, speed_knots: speed });
  }
  return out;
}

// NOSTROMO (MMSI 235071349), from prod: alongside in Malta at 0 kn until the
// 02:07 check on 12 Nov 2026, then Datalastic froze on a fix timestamped 07:11
// at 37.141640, 11.811811, 12.1 kn, returned unchanged on every check since.
const NOSTROMO_FIX_TIME = t("2026-11-12T07:11:00Z");
const NOSTROMO_FIRST_FROZEN_CHECK = t("2026-11-12T08:08:00.661Z");
const nostromoBefore: PriorCheck[] = [
  { check_time: t("2026-11-11T20:07:41Z"), latitude: "35.877392", longitude: "14.499732", speed_knots: "0.00" },
  { check_time: t("2026-11-12T02:07:50Z"), latitude: "35.877392", longitude: "14.499732", speed_knots: "0.00" },
];
const nostromoFix = { speedKnots: 12.1, latitude: 37.14164, longitude: 11.811811 };

describe("NOSTROMO: frozen Datalastic fix at 12.1 kn", () => {
  test("the first frozen check (fix 57 min old) is still treated as fresh", () => {
    const f = assessFixFreshness({
      now: NOSTROMO_FIRST_FROZEN_CHECK,
      ...nostromoFix,
      fixTime: NOSTROMO_FIX_TIME,
      priorChecks: nostromoBefore,
    });
    expect(f.stale).toBe(false);
    expect(f.pollHours).toBeNull();
  });

  test("once the fix is 2 h old it is stale, since the fix time, on the 2 h poll", () => {
    const now = t("2026-11-12T09:41:03Z");
    const f = assessFixFreshness({
      now,
      ...nostromoFix,
      fixTime: NOSTROMO_FIX_TIME,
      priorChecks: [...nostromoBefore, ...frozenChecks(NOSTROMO_FIRST_FROZEN_CHECK, now, "37.141640", "11.811811", "12.10")],
    });
    expect(f.stale).toBe(true);
    expect(f.reason).toBe("fix_age");
    expect(f.staleSince!.toISOString()).toBe("2026-11-12T07:11:00.000Z");
    expect(f.dead).toBe(false);
    expect(f.pollHours).toBe(STALE_POLL_HOURS);
    // Nothing new since the previous check: the scheduler skips passage handling.
    expect(f.samePositionAsLastCheck).toBe(true);
  });

  test("three weeks later (today) it is dead: stationary 6 h poll, stale since the last real fix", () => {
    const now = t("2026-12-02T21:45:01Z");
    const f = assessFixFreshness({
      now,
      ...nostromoFix,
      fixTime: NOSTROMO_FIX_TIME,
      priorChecks: frozenChecks(t("2026-12-01T20:00:00Z"), now, "37.141640", "11.811811", "12.10"),
    });
    expect(f.stale).toBe(true);
    expect(f.dead).toBe(true);
    expect(f.pollHours).toBe(DEAD_POLL_HOURS);
    expect(f.staleSince!.toISOString()).toBe("2026-11-12T07:11:00.000Z");
  });

  test("without a provider fix time, the frozen position alone marks it stale", () => {
    const now = t("2026-11-12T09:41:03Z");
    const f = assessFixFreshness({
      now,
      ...nostromoFix,
      fixTime: null,
      priorChecks: [...nostromoBefore, ...frozenChecks(NOSTROMO_FIRST_FROZEN_CHECK, now, "37.141640", "11.811811", "12.10")],
    });
    expect(f.stale).toBe(true);
    expect(f.reason).toBe("frozen_position");
    // The first check that saw the frozen position is the best estimate available.
    expect(f.staleSince!.toISOString()).toBe(NOSTROMO_FIRST_FROZEN_CHECK.toISOString());
    expect(f.pollHours).toBe(STALE_POLL_HOURS);
  });

  test("frozen position: one earlier match, or a span under 45 min, is not enough", () => {
    const now = t("2026-11-12T08:39:01Z");
    const oneMatch = assessFixFreshness({
      now, ...nostromoFix, fixTime: null,
      priorChecks: [...nostromoBefore, { check_time: NOSTROMO_FIRST_FROZEN_CHECK, latitude: "37.141640", longitude: "11.811811", speed_knots: "12.10" }],
    });
    expect(oneMatch.stale).toBe(false);

    const shortSpan = assessFixFreshness({
      now, ...nostromoFix, fixTime: null,
      priorChecks: [
        { check_time: t("2026-11-12T08:10:00Z"), latitude: "37.141640", longitude: "11.811811", speed_knots: "12.10" },
        { check_time: t("2026-11-12T08:25:00Z"), latitude: "37.141640", longitude: "11.811811", speed_knots: "12.10" },
      ],
    });
    expect(shortSpan.stale).toBe(false);
  });
});

describe("normal vessels are untouched", () => {
  // Real Datalastic sequence, Bahamas to Florida, 26 Nov 2026: fix ages 2 to 48 min.
  const underway: PriorCheck[] = [
    { check_time: t("2026-11-26T12:23:11Z"), latitude: "25.72842", longitude: "-79.812525", speed_knots: "10.3" },
    { check_time: t("2026-11-26T12:54:12Z"), latitude: "25.7984", longitude: "-79.84531", speed_knots: "10.2" },
    { check_time: t("2026-11-26T13:25:13Z"), latitude: "25.882198", longitude: "-79.890018", speed_knots: "10.1" },
    { check_time: t("2026-11-26T13:56:14Z"), latitude: "25.945003", longitude: "-79.938023", speed_knots: "9.1" },
  ];

  test("a moving vessel with a fresh fix and a changing position is not stale", () => {
    const f = assessFixFreshness({
      now: t("2026-11-26T14:27:14Z"),
      speedKnots: 10.3,
      latitude: 26.02022,
      longitude: -79.992403,
      fixTime: t("2026-11-26T14:23:49Z"),
      priorChecks: underway,
    });
    expect(f).toEqual({ stale: false, reason: null, staleSince: null, dead: false, pollHours: null, samePositionAsLastCheck: false });
  });

  test("sparse coverage (fix 48 min old) is still fresh", () => {
    const f = assessFixFreshness({
      now: t("2026-11-26T07:44:07Z"),
      speedKnots: 9.3,
      latitude: 24.935156,
      longitude: -79.447159,
      fixTime: t("2026-11-26T06:56:00Z"),
      priorChecks: [],
    });
    expect(f.stale).toBe(false);
  });

  test("out of coverage mid-crossing for 11 h: stale on the 2 h poll, not dead", () => {
    const f = assessFixFreshness({
      now: t("2026-11-26T07:13:03Z"),
      speedKnots: 8.8,
      latitude: 23.289301,
      longitude: -79.132111,
      fixTime: t("2026-11-25T19:57:26Z"),
      priorChecks: [],
    });
    expect(f.stale).toBe(true);
    expect(f.dead).toBe(false);
    expect(f.pollHours).toBe(STALE_POLL_HOURS);
  });

  test("a stopped vessel is never 'stale', however old its fix", () => {
    const f = assessFixFreshness({
      now: t("2026-12-02T12:00:00Z"),
      speedKnots: 0,
      latitude: 35.877392,
      longitude: 14.499732,
      fixTime: t("2026-11-20T12:00:00Z"),
      priorChecks: frozenChecks(t("2026-12-01T00:00:00Z"), t("2026-12-02T12:00:00Z"), "35.877392", "14.499732", "0.00", 360),
    });
    expect(f.stale).toBe(false);
  });

  test("a vessel slowing to a stop on the same spot is not frozen (earlier checks below underway speed)", () => {
    const f = assessFixFreshness({
      now: t("2026-11-26T16:00:00Z"),
      speedKnots: 2.5,
      latitude: 26.097605,
      longitude: -80.117905,
      fixTime: t("2026-11-26T15:58:00Z"),
      priorChecks: frozenChecks(t("2026-11-26T14:30:00Z"), t("2026-11-26T16:00:00Z"), "26.097605", "-80.117905", "0.5"),
    });
    expect(f.stale).toBe(false);
  });

  test("a provider timestamp in the future is ignored", () => {
    const f = assessFixFreshness({
      now: t("2026-11-26T14:27:14Z"),
      speedKnots: 10.3,
      latitude: 26.02022,
      longitude: -79.992403,
      fixTime: t("2026-11-26T18:00:00Z"),
      priorChecks: underway,
    });
    expect(f.stale).toBe(false);
  });

  test("a repeated position with a fresh, advancing fix time is NOT stale", () => {
    // Prod, 11 Nov 2026, Atlantic crossing: Datalastic returned 21.821700, -21.881700 at
    // 9.6 kn on four checks in a row while the fix time kept moving (4 to 8 min old).
    const prior: PriorCheck[] = [
      { check_time: t("2026-11-11T11:52:29Z"), latitude: "21.821700", longitude: "-21.881700", speed_knots: "9.60" },
      { check_time: t("2026-11-11T12:23:30Z"), latitude: "21.821700", longitude: "-21.881700", speed_knots: "9.60" },
      { check_time: t("2026-11-11T12:54:31Z"), latitude: "21.821700", longitude: "-21.881700", speed_knots: "9.60" },
    ];
    const f = assessFixFreshness({
      now: t("2026-11-11T13:25:32Z"),
      speedKnots: 9.6,
      latitude: 21.8217,
      longitude: -21.8817,
      fixTime: t("2026-11-11T13:19:00Z"),
      priorChecks: prior,
    });
    expect(f.stale).toBe(false);
  });

  test("a late fix with a NEW position is stale for polling but still counts for the passage", () => {
    // Prod, 29 Nov 2026: a fresh position arrived already 291 min old.
    const f = assessFixFreshness({
      now: t("2026-11-29T21:10:05Z"),
      speedKnots: 17.2,
      latitude: 36.5,
      longitude: 14.2,
      fixTime: t("2026-11-29T16:19:00Z"),
      priorChecks: [{ check_time: t("2026-11-29T20:39:00Z"), latitude: "36.1", longitude: "14.9", speed_knots: "17.2" }],
    });
    expect(f.stale).toBe(true);
    expect(f.pollHours).toBe(STALE_POLL_HOURS);
    expect(f.samePositionAsLastCheck).toBe(false);
  });

  test("anchoring mid-passage: the stop at under 2 kn is never judged, whatever the fix age", () => {
    const f = assessFixFreshness({
      now: t("2026-11-20T10:00:00Z"),
      speedKnots: 0.3,
      latitude: 39.5,
      longitude: 2.6,
      fixTime: t("2026-11-20T04:00:00Z"),
      priorChecks: [
        { check_time: t("2026-11-20T09:00:00Z"), latitude: "39.5", longitude: "2.6", speed_knots: "0.3" },
        { check_time: t("2026-11-20T08:00:00Z"), latitude: "39.4", longitude: "2.5", speed_knots: "8.0" },
      ],
    });
    expect(f.stale).toBe(false);
    expect(f.pollHours).toBeNull();
  });
});
