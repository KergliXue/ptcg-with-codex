// Deterministic RNG used by seeded matches and training games.
// Behaviour is intentionally small and dependency-free so a seed + recorded
// roll tape is enough to reproduce a game across Bun/Node versions.

function hashSeed(seed) {
  const text = String(seed);
  // xmur3
  let h = 1779033703 ^ text.length;
  for (let i = 0; i < text.length; i++) {
    h = Math.imul(h ^ text.charCodeAt(i), 3432918353);
    h = (h << 13) | (h >>> 19);
  }
  const next = () => {
    h = Math.imul(h ^ (h >>> 16), 2246822507);
    h = Math.imul(h ^ (h >>> 13), 3266489909);
    h ^= h >>> 16;
    return h >>> 0;
  };
  return [next(), next(), next(), next()];
}

// sfc32 seeded from xmur3. Each call to the returned function produces a
// number in [0, 1) with 46 bits of precision, matching the tape granularity
// used by practice/match.mjs.
export function seededRandom(seed) {
  let [a, b, c, d] = hashSeed(seed);
  const next32 = () => {
    a >>>= 0; b >>>= 0; c >>>= 0; d >>>= 0;
    let t = (a + b) | 0;
    a = b ^ (b >>> 9);
    b = (c + (c << 3)) | 0;
    c = (c << 21) | (c >>> 11);
    d = (d + 1) | 0;
    t = (t + d) | 0;
    c = (c + t) | 0;
    return t >>> 0;
  };
  // Warm up so similar strings diverge before the first recorded roll.
  for (let i = 0; i < 12; i++) next32();
  return () => {
    const hi = next32() & 0x3fff;
    const lo = next32();
    return (hi * 4294967296 + lo) / 70368744177664; // 2 ** 46
  };
}

export function normalizeSeed(seed) {
  if (seed === undefined || seed === null) return null;
  if (typeof seed === 'number' && !Number.isFinite(seed)) throw Error('seed 必须是有限数字或字符串');
  return String(seed);
}
