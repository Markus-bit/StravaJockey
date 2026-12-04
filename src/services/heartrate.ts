import { MatchedPoint } from "../domain/types";
import { driftNoise } from "./noise";

// Adds heart rate (heartRateBpm) to every point, based on time and effort.
// Needs timeISO and distanceOnRouteM on the points; uses `effort` from the pace model when
// present (climbs raise it even though the pace drops), otherwise speed.
//
// Model (all factors multiply):
//   warm-up   starts ~25 % lower and levels off over the first few minutes
//   drift     rises slowly, ~4 % by the end (cardiac drift)
//   effort    follows effort with a delay: rises within ~25 s, recovers over ~50 s   } scale with the
//   wobble    a slow, non-repeating random drift                                     } HR variability slider
// At 0 % variability the heart rate is steady apart from warm-up and drift.
// Peaks are compressed smoothly below a ceiling instead of being cut off, and the
// result is scaled so the time-weighted average is exactly avgBpm.

const MIN_BPM = 45;

export function generateHeartRate(opts: {
  points: MatchedPoint[];
  avgBpm: number;          // target average heart rate
  variability?: number;    // 0–0.3: how much the heart rate moves (0.1 = ±10 %)
  rand?: () => number;     // for tests / seeded output
}): MatchedPoint[] {
  const { points, avgBpm, rand = Math.random } = opts;
  if (points.length === 0) return [];
  const variability = Math.min(Math.max(opts.variability ?? 0, 0), 0.3);

  const t0 = Date.parse(points[0].timeISO!);
  const tSec = points.map(p => (Date.parse(p.timeISO!) - t0) / 1000);
  const totalSec = Math.max(tSec[tSec.length - 1], 1);
  const totalDist = points[points.length - 1].distanceOnRouteM || 0;
  const avgSpeed = totalDist / totalSec;

  // Slow random drift over ~2 minutes plus texture over ~30 s
  const noise = driftNoise(totalSec, [{ corr: 120, weight: 1 }, { corr: 30, weight: 0.5 }], rand);
  // How strongly effort shows up in the heart rate: 0 at 0 %, 1.15 at 10 %, 2 at 30 %
  const effortGain = 2 * Math.sqrt(variability / 0.3);

  // relative effort per point, normalised to a time-weighted average of 1
  const rawEffort = points.map((p, i) => {
    if (typeof p.effort === "number") return p.effort;
    if (i === 0) return 1;
    const dt = Math.max(tSec[i] - tSec[i - 1], 0.001);
    const speed = (p.distanceOnRouteM! - points[i - 1].distanceOnRouteM!) / dt;
    return avgSpeed > 0 ? speed / avgSpeed : 1;
  });
  let eSum = 0;
  for (let i = 1; i < points.length; i++) eSum += rawEffort[i] * (tSec[i] - tSec[i - 1]);
  const eMean = eSum > 0 ? eSum / totalSec : 1;

  let effort = 1;
  const raw = points.map((_, i) => {
    const target = Math.min(Math.max(rawEffort[i] / eMean, 0.3), 2);
    if (i > 0) {
      const dt = Math.max(tSec[i] - tSec[i - 1], 0.001);
      const tau = target > effort ? 25 : 50; // the heart speeds up faster than it recovers
      effort += (1 - Math.exp(-dt / tau)) * (target - effort);
    }
    const t = tSec[i];
    const warmup = 1 - 0.25 * Math.exp(-t / 120);
    const drift = 1 + 0.04 * (t / totalSec);
    const fromEffort = Math.max(0.6, 1 + effortGain * (effort - 1));
    const wobble = 1 + 0.25 * variability * noise(t);
    return warmup * drift * fromEffort * wobble;
  });

  // Soft ceiling: values approach `ceiling` but never exceed it
  const ceiling = Math.min(220, Math.max(205, avgBpm + 10));
  const knee = ceiling - 15;
  const soften = (bpm: number) => {
    const capped = bpm <= knee ? bpm : knee + 15 * Math.tanh((bpm - knee) / 15);
    return Math.max(capped, MIN_BPM);
  };

  // Find the scale that makes the time-weighted average exactly avgBpm after softening
  const timeWeightedMean = (vals: number[]) => {
    if (vals.length < 2) return vals[0] ?? 0;
    let sum = 0;
    for (let i = 1; i < vals.length; i++) sum += ((vals[i] + vals[i - 1]) / 2) * (tSec[i] - tSec[i - 1]);
    return sum / totalSec;
  };
  let scale = avgBpm / (timeWeightedMean(raw) || 1);
  let bpm = raw.map(r => soften(r * scale));
  for (let iter = 0; iter < 20; iter++) {
    const mean = timeWeightedMean(bpm);
    if (Math.abs(mean - avgBpm) < 0.05) break;
    scale *= avgBpm / mean;
    bpm = raw.map(r => soften(r * scale));
  }

  return points.map((p, i) => ({ ...p, heartRateBpm: Math.round(bpm[i]) }));
}
