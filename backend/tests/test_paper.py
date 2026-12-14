"""Paper trading's money logic, without a database or a script (btb.paper.step).

What has to hold for a forward test to mean anything: costs charged exactly
once and against the trader, no fill at a price the session could not have
had (same-bar lookahead), nothing filled for bars the trader missed, a
reversal that closes before it opens, and guards that stop the right things.
"""
from __future__ import annotations

import pytest

from btb.paper.broker import SimBroker
from btb.paper.ledger import Account, rebalance
from btb.paper.step import Bar, Ledger, Order, advance, flatten

COSTS = {"commission_pct": 0.1, "slippage_bps": 5}


def broker(**kw):
    return SimBroker({**COSTS, **kw})


def ledger(**kw):
    base = dict(cash=1000.0, position=0.0, last_target=0.0, peak=1000.0, status="running",
                reason=None, last_bar_ts=None)
    return Ledger(**{**base, **kw})


def bar(ts, o, c=None, h=None, low=None):
    c = o if c is None else c
    return Bar(ts, o, h if h is not None else max(o, c), low if low is not None else min(o, c), c)


def step(led, pending, b, target, *, contiguous=True, skipped=0, dd=25.0, start_px=100.0):
    return advance(led, pending, b, contiguous=contiguous, skipped=skipped, target=target,
                   broker=broker(), capital=1000.0, start_px=start_px, dd_limit_pct=dd)


# -- the broker and the ledger --------------------------------------------------------------

def test_costs_charged_once_and_against_the_trader():
    b = broker()
    buy = b.fill(2.0, 100.0)
    sell = b.fill(-2.0, 100.0)
    assert buy.price == pytest.approx(100.05)            # +5 bps
    assert sell.price == pytest.approx(99.95)             # -5 bps
    assert buy.fee == pytest.approx(2 * 100.05 * 0.001)   # 0.1% of notional, on top
    acct = Account()
    acct.apply(buy)
    acct.apply(sell)
    # A round trip at an unchanged price loses exactly the spread and two fees.
    assert acct.cash == pytest.approx(1000 - 2 * 0.10 - buy.fee - sell.fee)


def test_script_costs_in_ticks_and_cash_per_order():
    b = SimBroker({"commission_type": "cash_per_order", "commission_value": 1.5, "slippage_ticks": 2}, tick=0.01)
    f = b.fill(10, 50.0)
    assert f.price == pytest.approx(50.02) and f.fee == pytest.approx(1.5)


def test_sizing_never_borrows():
    b = broker()
    q = b.quantity(1.0, 1000.0, 100.0)
    f = b.fill(q, 100.0)
    assert q * f.price + f.fee <= 1000.0 + 1e-9


def test_reversal_closes_then_opens():
    acct = Account()
    rebalance(acct, 1.0, 100.0, broker())
    assert acct.position > 0
    fills = rebalance(acct, -1.0, 100.0, broker())
    assert len(fills) == 2
    assert fills[0].qty < 0 and fills[1].qty < 0 and acct.position < 0   # closed the long, then opened the short


# -- bar by bar -------------------------------------------------------------------------------

def test_signal_fills_at_the_next_bars_open_not_this_close():
    led = ledger(status="waiting")
    out = step(led, [], bar(0, 100, 101), 1.0)
    assert out.filled == [] and out.order is not None       # decided at the close, not filled
    assert out.order.signal_bar_ts == 0
    assert out.ledger.status == "running"
    o = Order(id=7, signal_bar_ts=0, target=1.0, reduce_only=False, reason="script target")
    out2 = step(out.ledger, [o], bar(60, 103, 104), 1.0)
    (order, rows), = out2.filled
    assert rows[0].ref == 103 and rows[0].price == pytest.approx(103 * 1.0005)   # bar 2's OPEN, not bar 1's close
    assert rows[0].why == "enter long"
    assert out2.equity["mark"] == 104
    assert out2.order is None                                # unchanged target: no new order


def test_missed_bars_fill_nothing():
    led = ledger(last_bar_ts=0)
    o = Order(id=1, signal_bar_ts=0, target=1.0, reduce_only=False, reason="script target")
    out = step(led, [o], bar(240, 120, 121), 1.0, contiguous=False, skipped=3)
    assert out.filled == [] and out.cancelled == [o]
    assert out.ledger.position == 0
    assert out.order is not None and out.order.signal_bar_ts == 240   # re-ordered for the next open
    assert any("missed 3" in m for _, m in out.events)


def test_stable_exposure_is_not_rebalanced():
    led = ledger(cash=0.5, position=9.9, last_target=1.0, last_bar_ts=0)
    out = step(led, [], bar(60, 101, 105), 0.995)
    assert out.order is None


def test_flat_target_exits_and_reverse_orders():
    led = ledger(cash=0.5, position=9.9, last_target=1.0, last_bar_ts=0)
    assert step(led, [], bar(60, 100), 0.0).order.target == 0.0
    assert step(led, [], bar(60, 100), -1.0).order.target == -1.0


def test_drawdown_past_the_limit_holds_and_allows_exits_only():
    led = ledger(cash=0.0, position=10.0, last_target=1.0, peak=1000.0, last_bar_ts=0)
    out = step(led, [], bar(60, 75, 70), 1.0, dd=25.0)       # equity 700: a 30% drawdown
    assert out.ledger.status == "held"
    assert out.order is None                                  # still long, nothing to add
    held = out.ledger
    exit_ = step(held, [], bar(120, 71, 72), 0.0, dd=25.0)
    assert exit_.order is not None and exit_.order.reduce_only
    flat = ledger(status="held", last_bar_ts=0)
    assert step(flat, [], bar(60, 100), 1.0).order is None    # held and flat: no new entries


def test_script_error_pauses_without_orders():
    out = step(ledger(last_bar_ts=0), [], bar(60, 100), RuntimeError("index out of bounds"))
    assert out.ledger.status == "paused" and out.order is None
    assert "index out of bounds" in out.events[-1][1]


def test_broken_ledger_halts():
    out = step(ledger(cash=float("nan"), last_bar_ts=0), [], bar(60, 100), 1.0)
    assert out.ledger.status == "halted" and out.order is None


def test_holding_is_measured_from_the_first_open():
    out = step(ledger(status="waiting"), [], bar(0, 100, 110), 0.0, start_px=100.0)
    assert out.equity["hold"] == pytest.approx(1100.0)


def test_stop_flattens_at_the_close():
    led = ledger(cash=2.0, position=10.0, last_target=1.0, last_bar_ts=60)
    pend = [Order(id=3, signal_bar_ts=60, target=1.0, reduce_only=False, reason="x")]
    out = flatten(led, pend, bar(60, 99, 98), broker=broker(), ts=999)
    (o, rows), = out.filled
    assert rows[0].qty == pytest.approx(-10.0) and rows[0].price == pytest.approx(98 * (1 - 0.0005))
    assert out.cancelled == pend and out.ledger.status == "stopped" and out.ledger.position == 0
