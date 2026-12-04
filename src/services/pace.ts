import { MatchedPoint } from "../domain/types";
import { driftNoise } from "./noise";
import { cornerDip, gradeAt, type Terrain } from "./terrain";

// Timestamps along the route: how fast the athlete moves where.
//
//   run   grade-adjusted pace: the energy cost of running uphill/downhill (an empirical
//         curve of the same shape as grade-adjusted-pace models). Runners let the pace drop
//         on climbs but also work a bit harder there (75 % of the extra cost shows up as
//         slower pace, 25 % as extra effort, which the heart rate picks up).
//   bike  physics: the rider's power against gravity, rolling resistance and air drag.
//         Riders push harder on climbs, ease off and coast on descents, and top out around
//         65 km/h.
//   both  a slow, non-repeating random drift (the "pace inconsistency" setting), slight
//         fatigue towards the end of long sessions, and a very slight slow-down in sharp
//         corners. Without elevation data the route is treated as flat.
//
// Afterwards everything is scaled so the average pace is exactly the one asked for.
// Every point also gets `effort` (relative metabolic power), used by the heart rate model.

export type Sport = "run" | "bike";

// Running: relative energy cost per metre at a gradient (1 = flat). Uphill rises steeply,
// gentle descents are cheapest (about -9 %), steep descents get expensive again (braking).
export function runCost(grade: number): number {
  const g = grade * 100;
  return g >= 0 ? 1 + 0.035 * g + 0.0006 * g * g : 1 + 0.0267 * g + 0.00148 * g * g;
}
const RUN_PACE_SHARE = 0.75; // share of the extra cost that shows up as slower pace

// Cycling physics
const MASS = 85, G = 9.81, CRR = 0.005, CDA = 0.32, RHO = 1.2;
const MAX_SPEED = 65 / 3.6, MIN_SPEED = 1.2;
export function bikeSpeed(powerW: number, grade: number): number {
  const s = grade / Math.sqrt(1 + grade * grade), c = 1 / Math.sqrt(1 + grade * grade);
  const lin = MASS * G * (CRR * c + s), cub = 0.5 * RHO * CDA;
  let v = 8;
  for (let k = 0; k < 30; k++) { // Newton on cub·v³ + lin·v − P = 0
    const f = cub * v ** 3 + lin * v - powerW, df = 3 * cub * v * v + lin;
    const next = df > 1e-6 ? v - f / df : v * 1.5;
    if (!(next > 0)) { v = v / 2; continue; }
    if (Math.abs(next - v) < 1e-4) { v = next; break; }
    v = next;
  }
  return Math.min(Math.max(v, MIN_SPEED), MAX_SPEED);
}
// Riders push harder on climbs (up to +30 % at 8 %) and stop pedalling on steeper descents
function bikePowerShape(grade: number): number {
  if (grade >= 0) return 1 + 0.3 * Math.min(grade / 0.08, 1);
  if (grade >= -0.02) return 1;
  if (grade <= -0.06) return 0.05;
  return 1 - 0.95 * ((-grade - 0.02) / 0.04);
}

export function generateTimestamps(opts: {
  points: MatchedPoint[];
  paceSecPerKm: number;       // e.g. 300 = 5:00/km (average for the whole activity)
  startTimeISO: string;       // start time
  paceVariability?: number;   // 0–0.5: how much the pace drifts around (0.2 ≈ ±20 %)
  sport?: Sport;
  terrain?: Terrain | null;   // elevation + corners; none = flat, no corners
  addPauses?: boolean;
  pauseEveryKm?: number;
  pauseSeconds?: number;
  rand?: () => number;        // for tests / seeded output
}): MatchedPoint[] {
  const {
    points, paceSecPerKm, startTimeISO, terrain,
    sport = "run",
    paceVariability = 0,
    addPauses = false,
    pauseEveryKm = 0,
    pauseSeconds = 0,
    rand = Math.random
  } = opts;
  if (points.length === 0) return [];

  const variability = Math.min(Math.max(paceVariability, 0), 0.5);
  const dist = points.map((p) => p.distanceOnRouteM!);
  const total = Math.max(dist[dist.length - 1], 1);
  const grade = gradeAt(terrain);
  const corner = cornerDip(terrain, sport === "bike" ? 25 : 15);
  // drifts over ~1 km plus texture over ~200 m; never repeats
  const noise = driftNoise(total, [{ corr: 900, weight: 1 }, { corr: 200, weight: 0.45 }], rand);
  // fatigue: 0.5 % on short sessions, up to 4 % slower by the end of 3 h+
  const estHours = (total / 1000) * paceSecPerKm / 3600;
  const fatigueMax = Math.min(Math.max(0.005 + (0.035 * (estHours - 0.5)) / 2.5, 0.005), 0.04);
  const fatigue = (d: number) => fatigueMax * (d / total) ** 1.6;

  // Per segment: relative time (sec per metre, any scale) and effort.
  // Each segment is evaluated at its ends and middle (Simpson's rule).
  const n = points.length;
  const segTime = new Float64Array(n); // [i] = segment i-1 -> i
  const effort = new Float64Array(n);

  if (sport === "run") {
    const factor = (d: number) => {
      const cost = runCost(grade(d));
      const random = Math.max(0.5, 1 + 0.5 * variability * noise(d));
      const pace = cost ** RUN_PACE_SHARE * random * (1 + fatigue(d)) / (1 - 0.05 * corner(d));
      return { pace, effort: cost / pace }; // metabolic power ∝ cost × speed
    };
    for (let i = 1; i < n; i++) {
      const a = factor(dist[i - 1]), m = factor((dist[i - 1] + dist[i]) / 2), b = factor(dist[i]);
      segTime[i] = (dist[i] - dist[i - 1]) * (a.pace + 4 * m.pace + b.pace) / 6;
      effort[i] = m.effort;
    }
  } else {
    // power multiplier along the route, then the base power that gives the asked-for average
    const shape = (d: number) =>
      bikePowerShape(grade(d)) * Math.max(0.2, 1 + 0.75 * variability * noise(d)) * (1 - fatigue(d));
    const samples: { g: number; p: number; dip: number }[][] = [];
    for (let i = 1; i < n; i++) {
      samples.push([dist[i - 1], (dist[i - 1] + dist[i]) / 2, dist[i]].map((d) => ({ g: grade(d), p: shape(d), dip: corner(d) })));
      effort[i] = 1 + 0.3 * (samples[i - 1][1].p - 1); // the heart doesn't follow power 1:1
    }
    const timeFor = (P: number, out?: Float64Array) => {
      let sum = 0;
      for (let i = 1; i < n; i++) {
        const [a, m, b] = samples[i - 1];
        const inv = (s: { g: number; p: number; dip: number }) => 1 / (bikeSpeed(P * s.p, s.g) * (1 - 0.12 * s.dip));
        const t = (dist[i] - dist[i - 1]) * (inv(a) + 4 * inv(m) + inv(b)) / 6;
        if (out) out[i] = t;
        sum += t;
      }
      return sum;
    };
    const target = (total / 1000) * paceSecPerKm;
    let lo = 1, hi = 3000;
    for (let k = 0; k < 45; k++) {
      const mid = Math.sqrt(lo * hi); // bisection on a log scale
      if (timeFor(mid) > target) lo = mid; else hi = mid;
    }
    timeFor(Math.sqrt(lo * hi), segTime);
  }

  // Normalise so the average pace is exactly paceSecPerKm
  let sum = 0;
  for (let i = 1; i < n; i++) sum += segTime[i];
  const scale = sum > 0 ? ((total / 1000) * paceSecPerKm) / sum : 0;

  // exact elapsed time in ms; rounding per segment would add up to a different pace
  let lastMs = new Date(startTimeISO).getTime();
  let lastKmMarker = 0; // for pauses every X km

  return points.map((p, i) => {
    if (i === 0) return { ...p, timeISO: new Date(lastMs).toISOString(), effort: effort[1] || 1 };
    lastMs += segTime[i] * scale * 1000;

    const kmHere = p.distanceOnRouteM! / 1000;
    if (addPauses && pauseEveryKm > 0) {
      if (Math.floor(kmHere / pauseEveryKm) > Math.floor(lastKmMarker / pauseEveryKm)) {
        lastMs += pauseSeconds * 1000;
      }
      lastKmMarker = kmHere;
    }

    return { ...p, timeISO: new Date(Math.round(lastMs)).toISOString(), effort: effort[i] };
  });
}
