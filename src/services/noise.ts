// Smooth random variation that never repeats: a mean-reverting random walk (an
// Ornstein–Uhlenbeck process) sampled on a fixed lattice and interpolated. Because the
// lattice depends only on the length, not on where the route points happen to be, the
// chart preview and the GPX file get exactly the same curve from the same seed.
//
// `components`: correlation lengths (same unit as x: metres or seconds) and their weights.
// Long ones give slow drifts, short ones add texture. The result has a standard deviation
// of about 1 and is clamped to ±2.5.
export function driftNoise(
  length: number,
  components: { corr: number; weight: number }[],
  rand: () => number = Math.random
): (x: number) => number {
  const gauss = gaussian(rand);
  const parts = components.map(({ corr, weight }) => {
    const step = Math.max(corr / 6, 1e-3);
    const n = Math.ceil(Math.max(length, 0) / step) + 2;
    const phi = Math.exp(-step / corr);
    const k = Math.sqrt(1 - phi * phi);
    const v = new Float64Array(n);
    v[0] = gauss();
    for (let i = 1; i < n; i++) v[i] = phi * v[i - 1] + k * gauss();
    return { step, v, weight };
  });
  const norm = Math.sqrt(parts.reduce((s, p) => s + p.weight * p.weight, 0)) || 1;
  return (x: number) => {
    let s = 0;
    for (const { step, v, weight } of parts) {
      const f = Math.min(Math.max(x / step, 0), v.length - 1);
      const i = Math.floor(f), t = f - i;
      const w = (1 - Math.cos(Math.PI * t)) / 2; // smooth (cosine) interpolation
      s += weight * (v[i] + ((v[i + 1] ?? v[i]) - v[i]) * w);
    }
    return Math.min(Math.max(s / norm, -2.5), 2.5);
  };
}

// Standard normal numbers from a uniform generator (Box–Muller)
function gaussian(rand: () => number) {
  let spare: number | null = null;
  return () => {
    if (spare !== null) { const s = spare; spare = null; return s; }
    const u = Math.max(rand(), 1e-12), v = rand();
    const r = Math.sqrt(-2 * Math.log(u));
    spare = r * Math.sin(2 * Math.PI * v);
    return r * Math.cos(2 * Math.PI * v);
  };
}

// Small seeded PRNG (mulberry32). The same seed gives the same sequence, so the
// chart preview and the downloaded GPX get exactly the same pace/heart rate curves.
export function seededRandom(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// Separate streams for pace and heart rate, derived from one seed
export const paceRandom = (seed?: number) => (seed === undefined ? Math.random : seededRandom(seed));
export const heartRateRandom = (seed?: number) =>
  seed === undefined ? Math.random : seededRandom((seed ^ 0x9e3779b9) >>> 0);
