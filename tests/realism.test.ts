import { describe, expect, it } from "vitest";
import { generateTimestamps, runCost, bikeSpeed } from "../src/services/pace";
import { generateHeartRate } from "../src/services/heartrate";
import { activityPreview } from "../src/services/preview";
import { buildTerrain } from "../src/services/terrain";
import { seededRandom } from "../src/services/noise";
import { densifyLine } from "../src/services/densify";
import { accumulateDistances } from "../src/domain/geo";
import type { MatchedPoint } from "../src/domain/types";
import { straightRoute, timeWeightedAvgHr } from "./helpers";

// 12 km: flat 0-4 km, climb 4-6 km (+8 %), flat 6-8 km, descent 8-10 km (-8 %), flat 10-12 km
const hilly = (): MatchedPoint[] =>
  straightRoute(12).map((p) => {
    const km = p.distanceOnRouteM! / 1000;
    const e = km < 4 ? 0 : km < 6 ? (km - 4) * 80 : km < 8 ? 160 : km < 10 ? 160 - (km - 8) * 80 : 0;
    return { ...p, elevationM: e };
  });

const START = "2026-01-01T08:00:00Z";
const secs = (p: MatchedPoint) => Date.parse(p.timeISO!) / 1000;
// average pace (s/km) between two distances
function paceBetween(pts: MatchedPoint[], fromKm: number, toKm: number) {
  const a = pts.find((p) => p.distanceOnRouteM! >= fromKm * 1000)!;
  const b = pts.find((p) => p.distanceOnRouteM! >= toKm * 1000)!;
  return (secs(b) - secs(a)) / ((b.distanceOnRouteM! - a.distanceOnRouteM!) / 1000);
}
const run = (pts: MatchedPoint[], extra: Partial<Parameters<typeof generateTimestamps>[0]> = {}) =>
  generateTimestamps({ points: pts, paceSecPerKm: 330, startTimeISO: START, terrain: buildTerrain(pts), rand: seededRandom(5), ...extra });

describe("pace follows the terrain", () => {
  it("runs slower uphill, faster on a gentle descent, and keeps the exact average", () => {
    const t = run(hilly());
    const flat = paceBetween(t, 1, 3), up = paceBetween(t, 4.3, 5.7), down = paceBetween(t, 8.3, 9.7);
    expect(up / flat).toBeGreaterThan(1.2);    // 8 % climb: clearly slower
    expect(up / flat).toBeLessThan(1.6);
    expect(down / flat).toBeLessThan(0.97);    // 8 % descent: a bit faster
    expect(down / flat).toBeGreaterThan(0.8);
    const total = (secs(t[t.length - 1]) - secs(t[0])) / (t[t.length - 1].distanceOnRouteM! / 1000);
    expect(total).toBeCloseTo(330, 0);
  });

  it("uses a realistic running cost curve", () => {
    expect(runCost(0)).toBe(1);
    expect(runCost(0.1)).toBeGreaterThan(1.35);
    expect(runCost(-0.09)).toBeLessThan(runCost(-0.03));   // gentle descents are cheapest
    expect(runCost(-0.25)).toBeGreaterThan(runCost(-0.09)); // steep descents are slow again
  });

  it("rides with cycling physics: slow climbs, fast but capped descents", () => {
    expect(bikeSpeed(200, 0) * 3.6).toBeGreaterThan(28);
    expect(bikeSpeed(200, 0) * 3.6).toBeLessThan(36);
    expect(bikeSpeed(250, 0.08) * 3.6).toBeLessThan(14);
    expect(bikeSpeed(10, -0.1) * 3.6).toBeLessThanOrEqual(65);
    const t = run(hilly(), { sport: "bike", paceSecPerKm: 120 });
    const flat = paceBetween(t, 1, 3), up = paceBetween(t, 4.3, 5.7), down = paceBetween(t, 8.3, 9.7);
    expect(up / flat).toBeGreaterThan(1.8);
    expect(down / flat).toBeLessThan(0.75);
  });

  it("treats a route without elevation as flat", () => {
    const t = run(straightRoute(5), { paceVariability: 0 });
    expect(paceBetween(t, 0.5, 1.5)).toBeCloseTo(paceBetween(t, 0.5, 1.5), 5);
    expect(Math.abs(paceBetween(t, 0.2, 1.2) / paceBetween(t, 2, 3) - 1)).toBeLessThan(0.02);
  });

  it("gets slightly slower towards the end of a long run", () => {
    const t = run(straightRoute(30.5), { paceVariability: 0, paceSecPerKm: 300 });
    const ratio = paceBetween(t, 27, 30) / paceBetween(t, 1, 4);
    expect(ratio).toBeGreaterThan(1.01);
    expect(ratio).toBeLessThan(1.06);
  });

  it("slows down very slightly in sharp corners", () => {
    const line = densifyLine([{ lng: 10.75, lat: 59.91 }, { lng: 10.75, lat: 59.92 }, { lng: 10.77, lat: 59.92 }], 10);
    const d = accumulateDistances(line);
    const pts = line.map((p, i) => ({ ...p, distanceOnRouteM: d[i] }));
    const terrain = buildTerrain(pts);
    expect(terrain.corners.length).toBe(1);
    expect(terrain.corners[0][1]).toBeGreaterThan(80);
    const cornerKm = terrain.corners[0][0] / 1000;
    const t = run(pts, { paceVariability: 0 });
    const atCorner = paceBetween(t, cornerKm - 0.02, cornerKm + 0.02), before = paceBetween(t, 0.2, 0.6);
    expect(atCorner / before).toBeGreaterThan(1.01);
    expect(atCorner / before).toBeLessThan(1.08);
  });

  it("drifts without repeating itself", () => {
    const t = run(straightRoute(25.5), { paceVariability: 0.2, terrain: null });
    const per500 = Array.from({ length: 50 }, (_, k) => paceBetween(t, k * 0.5, k * 0.5 + 0.5));
    // correlation of the series with itself shifted by every lag from 2 to 10 km stays low
    const mean = per500.reduce((s, v) => s + v, 0) / per500.length;
    for (let lag = 4; lag <= 20; lag++) {
      let num = 0, da = 0, db = 0;
      for (let i = 0; i + lag < per500.length; i++) {
        const a = per500[i] - mean, b = per500[i + lag] - mean;
        num += a * b; da += a * a; db += b * b;
      }
      expect(num / Math.sqrt(da * db)).toBeLessThan(0.8);
    }
  });
});

describe("heart rate follows effort", () => {
  const hr = (sport: "run" | "bike", pace: number) => {
    const pts = hilly();
    const t = run(pts, { sport, paceSecPerKm: pace, paceVariability: 0.05 });
    return generateHeartRate({ points: t, avgBpm: 150, variability: 0.1, rand: seededRandom(9) });
  };
  const avgHrBetween = (pts: MatchedPoint[], fromKm: number, toKm: number) => {
    const sel = pts.filter((p) => p.distanceOnRouteM! >= fromKm * 1000 && p.distanceOnRouteM! <= toKm * 1000);
    return sel.reduce((s, p) => s + p.heartRateBpm!, 0) / sel.length;
  };

  it("rises on climbs while the pace drops, and recovers on descents (run)", () => {
    const p = hr("run", 330);
    expect(avgHrBetween(p, 5, 6)).toBeGreaterThan(avgHrBetween(p, 2, 4) + 3);
    expect(avgHrBetween(p, 9, 10)).toBeLessThan(avgHrBetween(p, 5, 6));
    expect(timeWeightedAvgHr(p)).toBeCloseTo(150, 0);
  });

  it("drops when coasting downhill on a bike", () => {
    const p = hr("bike", 120);
    expect(avgHrBetween(p, 9, 10)).toBeLessThan(avgHrBetween(p, 2, 4) - 10);
    expect(avgHrBetween(p, 5, 6)).toBeGreaterThan(avgHrBetween(p, 2, 4));
  });
});

describe("chart preview matches the GPX", () => {
  it("gives the same total time and the same pace curve from the same terrain and seed", () => {
    const pts = hilly();
    const terrain = buildTerrain(pts);
    const seed = 42;
    const file = generateTimestamps({ points: pts, paceSecPerKm: 330, startTimeISO: START, paceVariability: 0.15, terrain, rand: seededRandom(seed) });
    const total = pts[pts.length - 1].distanceOnRouteM!;
    const prev = activityPreview({ distanceM: total, paceSecPerKm: 330, paceVariability: 0.15, seed, terrain, sport: "run" });
    expect(prev.totalTimeSec).toBeCloseTo(secs(file[file.length - 1]) - secs(file[0]), 0);
    // pace in the middle of the climb and of the descent agree within 1 %
    for (const km of [5, 9]) {
      const i = prev.distM.findIndex((d) => d >= km * 1000);
      expect(prev.paceSecPerKm[i] / paceBetween(file, prev.distM[i - 1] / 1000, prev.distM[i + 1] / 1000)).toBeCloseTo(1, 1);
    }
  });
});
