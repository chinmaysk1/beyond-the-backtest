"""Signal parity: after each closed bar, paper trading's replay must hold
exactly the position the script's backtest held after that bar.

Run on the real BTC 4h fixture with the library EMA cross, both ways a Pine
script can fill (on close, as the library does, and at the next open), and
long/short. The paper session then fills that change at the next open: the
same trades, one open later (see btb/paper/signal.py for why the pending
order is not read instead).

Skipped where PineForge is not installed (it is in the backend image).
"""
from __future__ import annotations

from pathlib import Path

import numpy as np
import pandas as pd
import pytest

pytest.importorskip("pineforge_codegen")
from btb.pine import native as N  # noqa: E402

if not N.available():
    pytest.skip("PineForge engine or the shim is not installed here", allow_module_level=True)

from btb.paper.signal import exposure_after       # noqa: E402
from btb.pine.program import Program, SYMINFO, runtime_inputs  # noqa: E402
from btb.pine.sandbox import Runner               # noqa: E402

FIXTURE = Path(__file__).parent / "fixtures" / "btcusd_4h.csv.gz"
LIB = Path(__file__).resolve().parents[1] / "btb" / "pine" / "library" / "ema_cross.pine"
BARS = 120                     # paper bars checked, each a full replay
SI = SYMINFO["crypto"]


def run_all(engine, feed, shared, task):
    equity, final, trades = engine.run(feed, inputs=shared["inputs"], overrides=shared["overrides"],
                                       trade_start_ms=task["start_ms"], syminfo=shared["syminfo"])
    return trades


def position_after(trades: np.ndarray, k: int) -> int:
    """The backtest's position sign after bar k's close."""
    for r in trades:
        e, x = int(r[N.ENTRY_BAR]), int(r[N.EXIT_BAR])
        if e <= k and (x > k or r[N.OPEN_AT_END] > 0):
            return 1 if r[N.IS_LONG] > 0 else -1
    return 0


@pytest.mark.parametrize("on_close", [True, False])
def test_replay_targets_match_the_backtests_positions(on_close):
    df = pd.read_csv(FIXTURE)
    src = LIB.read_text()
    if not on_close:
        src = src.replace("process_orders_on_close=true", "process_orders_on_close=false")
    prog = Program.from_source(src)
    ts = df["time"].to_numpy("int64")
    o, h, l, c, v = (df[k].to_numpy("float64") for k in ("open", "high", "low", "close", "volume"))
    # Fast EMAs, so a 120-bar stretch has several trades to compare.
    params = prog.resolve_params({"fast": 5, "slow": 13})
    inputs = runtime_inputs(prog, params)
    end = len(ts) - 1
    i0 = end - BARS - 1
    start = int(ts[i0])

    feed = N.bars(ts, o, h, l, c, v)
    shared = {"inputs": inputs, "overrides": {}, "syminfo": SI, "feeds": []}
    with Runner(prog.so(), feed, 1, shared) as r:
        trades, = r.map(run_all, [{"start_ms": start * 1000}], timeout=120)
    assert len(trades) >= 3, "the stretch should trade a few times"

    mismatches = []
    for t in range(i0, end):
        e = exposure_after(prog, ts[:t + 1], o[:t + 1], h[:t + 1], l[:t + 1], c[:t + 1], v[:t + 1],
                           start=start, inputs=inputs, overrides={}, syminfo=SI)
        want = position_after(trades, t)
        got = int(np.sign(round(e, 6)))
        if got != want:
            mismatches.append((t, got, want))
    assert not mismatches, f"{len(mismatches)} bars disagree, first: {mismatches[:5]}"
