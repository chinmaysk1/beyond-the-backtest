"""The script's intended exposure after the newest closed bar, by replay.

PineForge runs a script over a whole series; it is not built for stepping one
bar at a time. So after each closed bar the trader replays the frozen script
over every bar up to it -- the same compiled library, inputs, cost overrides
and adjusted series its backtest used -- with orders honoured only from the
session's first bar (PineForge's trade start), and reads the position the run
ends with. That position, as a fraction of the run's equity, is the target.

What the target is, exactly: the position the script's own broker HOLDS
after bar t closes -- its materialized position, not orders still pending.

* A script that fills on close (`process_orders_on_close`, as every library
  strategy does) holds its new position at t's close; the paper session fills
  the same change at t+1's open.
* A script that fills at the next open holds it from t+1. The paper session
  follows one bar later, every time. Reading the pending order instead was
  tried (a flat bar appended at t's close, for it to fill on) and rejected:
  whether PineForge fills that order depends on the script also running on
  the real t+1, so the flat bar sometimes produced a trade the backtest never
  took. A fixed one-bar lag is predictable; a phantom trade is not.
* PineForge closes an open position on the last bar, as TradingView's report
  does, and marks it OPEN_AT_END. Those trades are the open position.

Warm-up is bounded to WARMUP bars before the session's first bar: indicators
need history, but a 300,000-bar 5m series does not need replaying in full
every five minutes. A script whose signal depends on more history than that
is the exception, and its paper session says so (see WARMUP).
"""
from __future__ import annotations

import numpy as np

WARMUP = 5000


def open_exposure(trades, last_close: float, final_equity: float) -> float:
    """Signed position value over equity, from the trades still open at the end."""
    from ..pine import native as N
    if not np.isfinite(final_equity) or final_equity <= 0 or not len(trades):
        return 0.0
    opened = trades[trades[:, N.OPEN_AT_END] > 0]
    qty = float(sum((1 if r[N.IS_LONG] > 0 else -1) * r[N.QTY] for r in opened))
    return float(np.clip(qty * last_close / final_equity, -1, 1))


def task_replay(engine, feed, shared, task):
    equity, final, trades = engine.run(feed, inputs=shared["inputs"], overrides=shared["overrides"],
                                       trade_start_ms=task["start_ms"], syminfo=shared["syminfo"])
    return final, trades


def exposure_after(prog, ts, o, h, l, c, v, *, start: int, inputs: dict, overrides: dict,
                   syminfo: dict, feeds: list | None = None) -> float:
    """The script's exposure after the last bar given, orders honoured from `start`."""
    from ..pine import native as N
    from ..pine.sandbox import Runner
    i0 = int(np.searchsorted(ts, start, side="left"))
    if i0 >= len(ts):
        return 0.0
    lo = max(0, i0 - WARMUP)
    ts, o, h, l, c, v = (np.asarray(x[lo:], dtype=float if k else np.int64) for k, x in enumerate((ts, o, h, l, c, v)))
    feed = N.bars(ts, o, h, l, c, v)
    shared = {"inputs": inputs, "overrides": overrides, "syminfo": syminfo, "feeds": feeds or []}
    with Runner(prog.so(), feed, 1, shared) as runner:
        (final, trades), = runner.map(task_replay, [{"start_ms": int(start) * 1000}], timeout=60)
    return open_exposure(trades, float(c[-1]), float(final))


def target(conn, session: dict) -> float:
    """Exposure after the newest closed bar of the session's series, -1..1."""
    from ..engine.jobs import _feeds, load_series, parse_costs, program_for
    from ..pine.program import SYMINFO, runtime_inputs
    from .. import db

    row = db.strategy_by_id(conn, str(session["strategy_id"]))
    if not row or row.get("language") != "pine":
        raise ValueError("the session's strategy is missing or not Pine")
    prog = program_for(row["source"], row["source_sha"])
    series = load_series(conn, session["symbol"], session["timeframe"], session["adjust"])
    f = series.frame
    overrides, _ = prog.cost_overrides(parse_costs(session.get("costs") or None, series.asset_class))
    return exposure_after(prog, f.ts, f.open, f.high, f.low, f.close, f.volume,
                          start=int(session["trade_start_ts"]),
                          inputs=runtime_inputs(prog, prog.resolve_params(session["params"])),
                          overrides=overrides, syminfo=SYMINFO.get(series.asset_class, SYMINFO["crypto"]),
                          feeds=_feeds(conn, prog, series))
