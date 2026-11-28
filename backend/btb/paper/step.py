"""One closed bar of one paper session: pure, so the money logic is testable
without a database, a script or a clock.

The trader (trader.py) reads a session and its pending orders, asks the script
for its target exposure after the newest closed bar (signal.py), calls
`advance`, and writes the Outcome back in ONE transaction. A crash anywhere
before that commit leaves the session exactly as it was, and the same bar is
simply processed again.

Bar mode, the agreed first fill model:

* A target decided at bar t's close becomes an order, filled at bar t+1's
  open. Quantity is sized at fill time, from the session's own cash and
  position at that open (broker.quantity), so costs never reset the account to
  the replay's hypothetical balance.
* Exposure that has not changed is not rebalanced every bar.
* A reversal closes, then opens: two fills of one order.
* Downtime never manufactures fills. If bars were missed, pending orders are
  cancelled, the newest bar is marked, and the newest target is ordered for
  the next open.
* Guards: drawdown past the session's limit holds (no new entries; exits
  still go through); a script error pauses; a ledger that stops adding up
  halts.
"""
from __future__ import annotations

import math
from dataclasses import dataclass, field, replace

from .broker import SimBroker
from .ledger import Account, rebalance

CHANGE = 0.02          # a target this much away from the last one is a new order


@dataclass(frozen=True)
class Bar:
    ts: int            # open time, epoch seconds
    open: float
    high: float
    low: float
    close: float


@dataclass(frozen=True)
class Ledger:
    cash: float
    position: float
    last_target: float
    peak: float
    status: str
    reason: str | None
    last_bar_ts: int | None


@dataclass(frozen=True)
class Order:
    signal_bar_ts: int
    target: float
    reduce_only: bool
    reason: str
    id: int | None = None


@dataclass(frozen=True)
class FillRow:
    seq: int
    ts: int
    ref: float
    price: float
    qty: float         # signed
    fee: float
    why: str


@dataclass
class Outcome:
    ledger: Ledger
    filled: list[tuple[Order, list[FillRow]]] = field(default_factory=list)
    cancelled: list[Order] = field(default_factory=list)
    order: Order | None = None
    equity: dict | None = None
    events: list[tuple[str, str]] = field(default_factory=list)


def _why(before: float, after: float) -> str:
    if after == 0:
        return "exit"
    if before == 0 or before * after < 0:
        return "enter long" if after > 0 else "enter short"
    return "add" if abs(after) > abs(before) else "reduce"


def fill_order(acct: Account, order: Order, ref: float, ts: int, broker: SimBroker) -> list[FillRow]:
    rows = []
    before = acct.position
    for k, f in enumerate(rebalance(acct, order.target, ref, broker, reduce_only=order.reduce_only)):
        after = before + f.qty
        rows.append(FillRow(k, ts, ref, f.price, f.qty, f.fee, _why(before, 0.0 if abs(after) < 1e-10 else after)))
        before = after
    return rows


def exposure(position: float, cash: float, mark: float) -> float:
    eq = cash + position * mark
    return 0.0 if eq <= 0 else position * mark / eq


def advance(ledger: Ledger, pending: list[Order], bar: Bar, *, contiguous: bool, skipped: int,
            target: float | BaseException | None, broker: SimBroker, capital: float,
            start_px: float, dd_limit_pct: float) -> Outcome:
    """Move a session forward to the close of `bar`.

    `contiguous`: `bar` is the bar right after the last one processed (or the
    session's first bar). `skipped`: closed bars passed over since the last
    processed one. `target`: the script's exposure after `bar` closed, an
    exception if the script failed, or None to decide nothing (a guard has
    already paused the session).
    """
    out = Outcome(ledger=ledger)
    acct = Account(cash=ledger.cash, position=ledger.position)
    status, reason = ledger.status, ledger.reason

    # 1. Orders from the previous close fill at this bar's open -- unless bars
    #    were missed, in which case that open is not the one they were for.
    for o in pending:
        if contiguous and o.signal_bar_ts == ledger.last_bar_ts:
            rows = fill_order(acct, o, bar.open, bar.ts, broker)
            out.filled.append((o, rows))
        else:
            out.cancelled.append(o)
    if skipped > 0:
        out.events.append(("info", f"The trader missed {skipped} closed bar{'s' if skipped != 1 else ''}; "
                                   "nothing was filled for them. It carries on from the newest one."))

    # 2. Mark at the close, and check the ledger still adds up.
    eq = acct.equity(bar.close)
    if not (math.isfinite(acct.cash) and math.isfinite(acct.position) and math.isfinite(eq)):
        return _halt(out, ledger, "the ledger stopped adding up")
    peak = max(ledger.peak, eq)
    out.equity = {"bar_ts": bar.ts, "cash": acct.cash, "position": acct.position, "mark": bar.close,
                  "equity": eq, "hold": capital * bar.close / start_px}
    if eq <= 0:
        status, reason = "halted", "the account is used up"
        out.events.append(("error", "The balance reached zero. The session is halted."))

    dd = (1 - eq / peak) * 100 if peak > 0 else 0.0
    if status in ("waiting", "running") and dd > dd_limit_pct:
        status, reason = "held", f"drawdown passed the {dd_limit_pct:g}% limit"
        out.events.append(("hold", f"Drawdown reached {dd:.1f}%, past this session's {dd_limit_pct:g}% limit. "
                                   "No new entries until you resume or stop it; exits still go through."))
    elif status == "waiting":
        status = "running"

    # 3. What the script wants after this close.
    last_target = ledger.last_target
    if isinstance(target, BaseException):
        status, reason = "paused", "the script errored"
        out.events.append(("error", f"Script error after the bar that opened {bar.ts}: {str(target)[:300]}. "
                                    "Paused: no new orders, position kept."))
    elif target is not None and status in ("running", "held"):
        t = max(-1.0, min(1.0, float(target)))
        now = exposure(acct.position, acct.cash, bar.close)
        flips = (t > 0) != (acct.position > 0) or (t < 0) != (acct.position < 0)
        if flips or abs(t - last_target) > CHANGE:
            if status == "running":
                out.order = Order(signal_bar_ts=bar.ts, target=t, reduce_only=False, reason="script target")
            elif acct.position and (t * now <= 0 or abs(t) < abs(now) - CHANGE):
                # Held: only orders that shrink the position go through.
                out.order = Order(signal_bar_ts=bar.ts, target=t, reduce_only=True,
                                  reason="script target (held: exits only)")
        last_target = t

    out.ledger = replace(ledger, cash=acct.cash, position=acct.position, last_target=last_target,
                         peak=peak, status=status, reason=reason, last_bar_ts=bar.ts)
    return out


def flatten(ledger: Ledger, pending: list[Order], bar: Bar, *, broker: SimBroker, ts: int) -> Outcome:
    """Stop: sell (or cover) everything at the newest close and end the session."""
    out = Outcome(ledger=ledger, cancelled=list(pending))
    acct = Account(cash=ledger.cash, position=ledger.position)
    if acct.position:
        o = Order(signal_bar_ts=bar.ts, target=0.0, reduce_only=True, reason="stop & flatten")
        rows = [replace(r, why="stop & flatten") for r in fill_order(acct, o, bar.close, bar.ts, broker)]
        out.order = o
        out.filled.append((o, rows))
        out.events.append(("stop", "Stopped by you and sold at the latest close."))
    else:
        out.events.append(("stop", "Stopped by you."))
    out.ledger = replace(ledger, cash=acct.cash, position=acct.position, last_target=0.0,
                         status="stopped", reason=None)
    return out


def _halt(out: Outcome, ledger: Ledger, why: str) -> Outcome:
    out.filled, out.order = [], None
    out.events.append(("error", f"Halted: {why}. It needs checking before it can trade again."))
    out.ledger = replace(ledger, status="halted", reason=why)
    return out
