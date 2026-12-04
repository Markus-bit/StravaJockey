import type { MatchedPoint } from "../domain/types";

// What the pace and heart-rate models need to know about the route, in a compact form that
// the browser can send back for the chart preview (so the charts and the GPX file are built
// from exactly the same data):
//   elevationM  heights resampled every `spacingM` metres (null: no elevation -> flat)
//   corners     [distance along the route (m), turn angle (degrees)] for every sharp turn
export type Terrain = {
  spacingM: number;
  elevationM: number[] | null;
  corners: [number, number][];
};

const MAX_SAMPLES = 4000;
const CORNER_ARM_M = 20;      // heading measured this far before and after a point
const CORNER_MIN_DEG = 50;    // gentler bends are not corners
const CORNER_MERGE_M = 40;    // one corner per this much route

export function buildTerrain(points: MatchedPoint[]): Terrain {
  const d = points.map((p) => p.distanceOnRouteM ?? 0);
  const total = d[d.length - 1] ?? 0;
  const spacingM = Math.max(25, Math.ceil(total / (MAX_SAMPLES - 1)));

  // 1) elevation every spacingM metres (linear interpolation between route points)
  let elevationM: number[] | null = null;
  if (points.some((p) => typeof p.elevationM === "number")) {
    elevationM = [];
    let j = 0;
    for (let x = 0; x <= total + 1e-6; x += spacingM) {
      while (j < points.length - 2 && d[j + 1] < x) j++;
      const a = points[j], b = points[j + 1] ?? a;
      const ea = a.elevationM ?? b.elevationM ?? null, eb = b.elevationM ?? ea;
      const span = d[j + 1] - d[j];
      const t = span > 0 ? Math.min(Math.max((x - d[j]) / span, 0), 1) : 0;
      const e = ea === null || eb === null ? null : ea + (eb - ea) * t;
      elevationM.push(e === null ? NaN : Math.round(e * 10) / 10);
    }
    elevationM = fillGaps(elevationM);
  }

  // 2) sharp turns: compare the heading 20 m before and 20 m after each point
  const candidates: [number, number][] = [];
  let a = 0, b = 0;
  for (let i = 0; i < points.length; i++) {
    while (a < i && d[i] - d[a + 1] >= CORNER_ARM_M) a++;
    while (b < points.length - 1 && d[b] - d[i] < CORNER_ARM_M) b++;
    if (a === i || b === i || d[i] - d[a] < CORNER_ARM_M * 0.6 || d[b] - d[i] < CORNER_ARM_M * 0.6) continue;
    const turn = Math.abs(angleDiff(bearing(points[a], points[i]), bearing(points[i], points[b])));
    if (turn >= CORNER_MIN_DEG) candidates.push([d[i], turn]);
  }
  // keep the sharpest point of each bend
  const corners: [number, number][] = [];
  for (const c of candidates) {
    const last = corners[corners.length - 1];
    if (last && c[0] - last[0] < CORNER_MERGE_M) {
      if (c[1] > last[1]) corners[corners.length - 1] = c;
    } else corners.push(c);
  }
  return { spacingM, elevationM, corners: corners.map(([x, t]) => [Math.round(x), Math.round(t)]) };
}

// Smoothed gradient (rise / run) at any distance. Elevation data is noisy at short range,
// so heights are averaged over ~100 m first and the gradient is taken over ±50 m.
export function gradeAt(terrain: Terrain | null | undefined): (distM: number) => number {
  const e = terrain?.elevationM;
  if (!e || e.length < 3) return () => 0;
  const s = terrain!.spacingM;
  const half = Math.max(1, Math.round(50 / s));
  const smooth = e.map((_, i) => {
    let sum = 0, n = 0;
    for (let k = i - half; k <= i + half; k++) if (k >= 0 && k < e.length) { sum += e[k]; n++; }
    return sum / n;
  });
  const g = smooth.map((_, i) => {
    const lo = Math.max(0, i - half), hi = Math.min(e.length - 1, i + half);
    return hi > lo ? (smooth[hi] - smooth[lo]) / ((hi - lo) * s) : 0;
  });
  return (x: number) => {
    const f = Math.min(Math.max(x / s, 0), g.length - 1);
    const i = Math.floor(f), t = f - i;
    const v = g[i] + ((g[i + 1] ?? g[i]) - g[i]) * t;
    return Math.min(Math.max(v, -0.35), 0.35);
  };
}

// 0..1: how much of a corner's slowdown applies at this distance (a smooth dip around
// each corner, deeper for sharper turns: 50° barely, 135° and more fully)
export function cornerDip(terrain: Terrain | null | undefined, widthM: number): (distM: number) => number {
  const corners = terrain?.corners ?? [];
  if (!corners.length) return () => 0;
  return (x: number) => {
    let dip = 0;
    // corners are sorted by distance: binary search for the nearest ones
    let lo = 0, hi = corners.length - 1;
    while (lo < hi) { const m = (lo + hi) >> 1; if (corners[m][0] < x - 3 * widthM) lo = m + 1; else hi = m; }
    for (let k = lo; k < corners.length && corners[k][0] <= x + 3 * widthM; k++) {
      const [cx, angle] = corners[k];
      const sharp = Math.min(Math.max((angle - CORNER_MIN_DEG) / (135 - CORNER_MIN_DEG), 0), 1);
      dip = Math.max(dip, sharp * Math.exp(-(((x - cx) / widthM) ** 2) / 2));
    }
    return dip;
  };
}

function bearing(p: { lat: number; lng: number }, q: { lat: number; lng: number }) {
  const y = q.lat - p.lat, x = (q.lng - p.lng) * Math.cos((p.lat * Math.PI) / 180);
  return (Math.atan2(y, x) * 180) / Math.PI;
}
function angleDiff(a: number, b: number) {
  return ((b - a + 540) % 360) - 180;
}
function fillGaps(v: number[]): number[] | null {
  const known = v.flatMap((x, i) => (Number.isNaN(x) ? [] : [i]));
  if (!known.length) return null;
  const out = [...v];
  for (let i = 0; i < known[0]; i++) out[i] = out[known[0]];
  for (let i = known[known.length - 1] + 1; i < out.length; i++) out[i] = out[known[known.length - 1]];
  for (let k = 1; k < known.length; k++) {
    const p = known[k - 1], q = known[k];
    for (let i = p + 1; i < q; i++) out[i] = out[p] + ((out[q] - out[p]) * (i - p)) / (q - p);
  }
  return out;
}
