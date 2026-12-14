"""Exploratory pointwise block bootstrap; not a calibrated prediction band."""
import numpy as np


def cone(returns, bars: int, capital=1000.0, seed=0):
    sample = np.asarray(returns, dtype=float)
    if len(sample) < 100 or bars < 1 or not np.isfinite(sample).all() or (sample <= -1).any():
        return None
    # Bound both work and horizon explicitly; never pretend an uncomputed band exists.
    if bars > 10_000:
        return None
    block = max(2, int(np.sqrt(len(sample))))
    rng = np.random.default_rng(seed)
    paths = np.ones(256)
    for offset in range(0, bars, block):
        starts = rng.integers(0, len(sample), size=256)
        ix = (starts[:, None] + np.arange(min(block, bars-offset))) % len(sample)
        paths *= np.prod(1 + sample[ix], axis=1)
    lo, hi = np.quantile(paths * capital, [0.05, 0.95])
    return float(lo), float(hi)
