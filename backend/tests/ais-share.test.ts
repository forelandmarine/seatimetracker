import { describe, test, expect } from "bun:test";
import { parseSharedResponse, SHARE_WINDOW_MINUTES } from "../src/utils/aisShare";

// Real body logged for LIONHEART (MMSI 244004647), 3 Dec 2026.
const body = JSON.stringify({
  name: "LIONHEART", mmsi: "244004647", imo: "9598658", speed_knots: 10.3,
  latitude: 20.25728833333333, longitude: -25.311611666666668, course: 253.1, heading: 249,
  timestamp: "2026-12-03T00:31:37.000Z", timestamp_from_provider: true, status: "Under way sailing",
  destination: "ANTIGUA", eta: "2026-12-12T18:00:00Z", callsign: null, ship_type: "Sailing Vessel",
  flag: "NL", is_moving: true, error: null,
});
const loggedAt = new Date("2026-12-03T01:47:29.811Z");
const row = { vessel_id: "other", response_body: body, created_at: loggedAt };
const min = (n: number) => new Date(loggedAt.getTime() + n * 60_000);

describe("parseSharedResponse", () => {
  test("a 15 min old answer is reused, with the provider fix time revived as a Date", () => {
    const d = parseSharedResponse<any>(row, min(15))!;
    expect(d).not.toBeNull();
    expect(d.timestamp).toBeInstanceOf(Date);
    expect(d.timestamp!.toISOString()).toBe("2026-12-03T00:31:37.000Z");
    expect(d.timestamp_from_provider).toBe(true);
    expect(d.latitude).toBe(20.25728833333333);
    expect(d.is_moving).toBe(true);
  });

  test("older than the window, or from the future, is not reused", () => {
    expect(parseSharedResponse<any>(row, min(SHARE_WINDOW_MINUTES + 1))).toBeNull();
    expect(parseSharedResponse<any>(row, min(-1))).toBeNull();
  });

  test("the window is shorter than the 30 min underway poll", () => {
    expect(SHARE_WINDOW_MINUTES).toBeLessThan(30);
  });

  test("errors, missing positions and bad JSON are not reused", () => {
    const bad = (b: string | null) => parseSharedResponse<any>({ ...row, response_body: b }, min(5));
    expect(bad(null)).toBeNull();
    expect(bad("{not json")).toBeNull();
    expect(bad(JSON.stringify({ ...JSON.parse(body), error: "x" }))).toBeNull();
    expect(bad(JSON.stringify({ ...JSON.parse(body), latitude: null }))).toBeNull();
  });

  test("an unparseable fix time becomes null (the guard then falls back to position)", () => {
    const d = parseSharedResponse<any>({ ...row, response_body: JSON.stringify({ ...JSON.parse(body), timestamp: "garbage" }) }, min(5))!;
    expect(d.timestamp).toBeNull();
  });
});
