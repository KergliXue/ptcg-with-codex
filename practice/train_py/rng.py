"""Bit-compatible port of practice/rng.mjs's xmur3 + sfc32 generator.

Used only for reproducible PPO minibatch shuffling (the JS rollout actor is
still the sole consumer of the sampling RNG). Keeping the same shuffle order
lets the parity tests compare Python and JS updates minibatch by minibatch.
"""
from __future__ import annotations

MASK32 = 0xFFFFFFFF


def _u32(value: int) -> int:
    return value & MASK32


def _imul(a: int, b: int) -> int:
    return ((a & MASK32) * (b & MASK32)) & MASK32


def _hash_seed(seed: str) -> list[int]:
    units = memoryview(seed.encode("utf-16-le")).cast("H")
    h = _u32(1779033703 ^ len(units))
    for code in units:
        h = _u32(_imul(h ^ int(code), 3432918353))
        h = _u32((h << 13) | (h >> 19))
    out = []
    for _ in range(4):
        h = _u32(_imul(h ^ (h >> 16), 2246822507))
        h = _u32(_imul(h ^ (h >> 13), 3266489909))
        h = _u32(h ^ (h >> 16))
        out.append(h)
    return out


def seeded_random(seed: str):
    """Return a callable matching seededRandom(String(seed)) in JS."""
    a, b, c, d = _hash_seed(str(seed))

    def next32() -> int:
        nonlocal a, b, c, d
        t = _u32(a + b)
        a = _u32(b ^ (b >> 9))
        b = _u32(c + _u32(c << 3))
        c = _u32((c << 21) | (c >> 11))
        d = _u32(d + 1)
        t = _u32(t + d)
        c = _u32(c + t)
        return t

    for _ in range(12):
        next32()

    def rng() -> float:
        hi = next32() & 0x3FFF
        lo = next32()
        return (hi * 4294967296 + lo) / 70368744177664

    return rng


def shuffled_order(n: int, rng) -> list[int]:
    """Fisher-Yates in the exact direction used by practice/train/trainer.mjs."""
    order = list(range(n))
    for i in range(n - 1, 0, -1):
        j = int(rng() * (i + 1))
        order[i], order[j] = order[j], order[i]
    return order
