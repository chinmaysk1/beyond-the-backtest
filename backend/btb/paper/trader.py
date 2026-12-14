"""The trader: its own process, so research code can never place an order.

    python -m btb.paper trader            # the loop the btb-trader container runs
    python -m btb.paper trader --once     # one pass, for testing

Every few seconds:

1. **Feed.** For each market an active session trades, fetch its newest bar
   as soon as it has closed, through the one audited ingest path
   (ingest_series), with a backoff while a venue has not published yet. The
   worker's own refresh only runs between jobs and at most every five
   minutes; a paper session cannot wait behind a sweep. Measured: the delay
   from bar close to stored, recorded on each session.
2. **Trade.** For each active session with a newly closed bar, in its own
   transaction: lock it, fill its pending order at that bar's open, mark at
   its close, ask the frozen script for its target (signal.py), order the
   change for the next open, and commit -- or nothing (step.py).
3. **Guard.** A next bar that misses its publication budget while its market
   is open pauses the session (it resumes when bars arrive); a script error
   pauses it; a drawdown past its limit holds it; a broken ledger halts it.

Sessions the web app marked `stopping` are flattened at the newest close.
"""
from __future__ import annotations

import os
import socket
import time
import traceback

import psycopg

from .. import db
from ..data.bars import tf_seconds
from . import signal as SIG
from . import store as S
from .broker import SimBroker
from .step import advance, flatten


def _log(msg: str) -> None:
    print(time.strftime("%Y-%m-%d %H:%M:%S ") + msg, flush=True)


def budget(timeframe: str) -> int:
    """How long after a bar should close it may take to arrive before the
    session pauses as stale. A fixed grace is too loose for 5m bars and too
    tight for daily ones."""
    return max(120, min(1800, tf_seconds(timeframe) // 4))


def next_close(last_ts: int, timeframe: str, asset_class: str) -> int:
    """When the bar after the newest stored one is due to close."""
    if asset_class == "equity":
        from .calendar import next_close as nyse
        return nyse(last_ts, timeframe, "equity")
    return last_ts + 2 * tf_seconds(timeframe)


def broker_for(s: dict) -> SimBroker:
    return SimBroker((s.get("config") or {}).get("costs") or {})


# -- one session ------------------------------------------------------------------------

def process(conn, sid: int, *, now: int | None = None, target_fn=SIG.target) -> str | None:
    """Advance one session if it has something to do. Returns what happened."""
    now = int(now or time.time())
    with conn.transaction():
        s = S.lock(conn, sid)
        if s is None:
            return None                                   # another trader has it
        status = s["status"]
        stale_paused = status == "paused" and (s["reason"] or "").startswith("data stale")
        if status in ("halted", "stopped") or (status == "paused" and not stale_paused):
            return None
        src = S.source_of(conn, s["symbol"], s["timeframe"])
        if not src or src[1] is None:
            return None
        source, last = src
        broker = broker_for(s)
        S.set_due(conn, sid, next_close(last, s["timeframe"], s["asset_class"]))

        if status == "stopping":
            bar = S.bar_at(conn, source, s["symbol"], s["timeframe"], last)
            out = flatten(S.ledger_of(s), S.pending(conn, sid), bar, broker=broker, ts=now)
            S.write(conn, sid, out, now=now, stopped=True)
            return "stopped"

        if s["trade_start_ts"] is None:
            first = S.closed_bars(conn, source, s["symbol"], s["timeframe"], after=None,
                                  at_least=int(s["started_ts"]), through=last, limit=1)
            if not first:
                return _stale(conn, s, last, now)
            S.set_start(conn, sid, first[0])
            s["trade_start_ts"], s["start_px"] = first[0].ts, first[0].open

        prev = None if s["last_bar_ts"] is None else int(s["last_bar_ts"])
        new = S.closed_bars(conn, source, s["symbol"], s["timeframe"], after=prev,
                            at_least=int(s["trade_start_ts"]), through=last)
        if not new:
            return _stale(conn, s, last, now)
        bar = new[-1]
        if len(new) == 2000:                              # a long outage: count, don't fetch
            skipped = S.bars_between(conn, source, s["symbol"], s["timeframe"],
                                     prev if prev is not None else int(s["trade_start_ts"]) - 1, bar.ts)
        else:
            skipped = len(new) - 1
        ledger = S.ledger_of(s)
        if stale_paused:
            from dataclasses import replace
            ledger = replace(ledger, status="running" if prev is not None else "waiting", reason=None)
            S.event(conn, sid, now, "resume", "Fresh bars arrived; trading again.")
        try:
            target = target_fn(conn, s)
        except Exception as e:                            # noqa: BLE001 -- the script's failure, recorded
            target = e
        out = advance(ledger, S.pending(conn, sid), bar, contiguous=(skipped == 0),
                      skipped=skipped if prev is not None else 0, target=target, broker=broker,
                      capital=float(s["initial_capital"]), start_px=float(s["start_px"]),
                      dd_limit_pct=float(s["dd_limit_pct"]))
        lag = now - (bar.ts + tf_seconds(s["timeframe"]))
        S.write(conn, sid, out, now=now, lag_s=float(lag))
        return f"bar {bar.ts} -> {out.ledger.status}" + (f", order {out.order.target:+.2f}" if out.order else "")


def _stale(conn, s: dict, last: int, now: int) -> str | None:
    if s["status"] not in ("waiting", "running", "held"):
        return None
    due = next_close(last, s["timeframe"], s["asset_class"])
    if now <= due + budget(s["timeframe"]):
        return None
    when = time.strftime("%d %b %H:%M UTC", time.gmtime(last + tf_seconds(s["timeframe"])))
    S.set_status(conn, s["id"], "paused", f"data stale: no new {s['timeframe']} bar since {when}")
    S.event(conn, s["id"], now, "stale", f"The next {s['timeframe']} bar did not arrive within its "
            f"{budget(s['timeframe']) // 60} min budget. Paused: no new orders, position kept. "
            "It resumes on its own when bars arrive.")
    return "paused: stale"


# -- the feeder -----------------------------------------------------------------------

class Feeder:
    """Fetch each active market's bar as soon as it closes, with a backoff
    while the venue has not published it yet."""

    def __init__(self, log=_log):
        self.log = log
        self.wait: dict[tuple, tuple[float, float]] = {}   # key -> (next ask, current backoff)
        self._universe = None

    def entry(self, symbol: str, timeframe: str) -> dict | None:
        if self._universe is None:
            from ..data.ingest import load_universe
            self._universe = {(e["symbol"], e["timeframe"]): e for e in load_universe()}
        return self._universe.get((symbol, timeframe))

    def run(self, conn, trader_conn, now: float | None = None) -> int:
        from ..data.ingest import ingest_series
        from ..engine.refresh import _epoch
        now = now or time.time()
        fetched = 0
        for a in S.active_series(trader_conn):
            key = (a["symbol"], a["timeframe"])
            src = S.source_of(conn, *key)
            e = self.entry(*key)
            if not src or src[1] is None or e is None:
                continue
            step = tf_seconds(a["timeframe"])
            due = next_close(src[1], a["timeframe"], a["asset_class"])
            ask_at, back = self.wait.get(key, (0.0, 0.0))
            if now < due + 3 or now < ask_at:
                continue
            try:
                r = ingest_series(conn, e["kind"], e["symbol"], e["timeframe"], since=_epoch(e.get("since")),
                                  asset_class=e["asset_class"], **({"venue": e["venue"]} if e.get("venue") else {}))
            except Exception as ex:                        # noqa: BLE001
                conn.rollback()
                self.log(f"feed ERR {key}: {type(ex).__name__}: {str(ex)[:120]}")
                back = min(max(back * 2, 15.0), 300.0)
                self.wait[key] = (now + back, back)
                continue
            fetched += 1
            after = S.source_of(conn, *key)
            if after and after[1] is not None and after[1] > src[1]:
                delay = now - (after[1] + step)
                S.set_delay(trader_conn, a["symbol"], a["timeframe"], round(delay, 1))
                trader_conn.commit()
                self.wait[key] = (0.0, 0.0)
                self.log(f"feed {a['symbol']} {a['timeframe']}: new bar, {delay:.0f}s after close")
            else:
                back = min(max(back * 2, 10.0), max(30.0, min(300.0, step / 4)))
                self.wait[key] = (now + back, back)
        return fetched


# -- the loop -------------------------------------------------------------------------

def trader_dsn() -> str:
    """The trader's own role when configured (deploy/paper-roles.sql): it may
    read market data and strategies and write only paper_* tables."""
    user = os.environ.get("BTB_TRADER_DB_USER")
    if not user:
        return db.dsn()
    pw = os.environ.get("BTB_TRADER_DB_PASSWORD", "")
    parts = [p for p in db.dsn().split() if not p.startswith(("user=", "password="))]
    return " ".join(parts + [f"user={user}", f"password={pw}"])


def run(*, poll: float = 5.0, once: bool = False, feed: bool = True) -> None:
    name = f"{socket.gethostname()}:{os.getpid()}"
    _log(f"trader {name} up; poll={poll}s feed={'on' if feed else 'off'}")
    feeder = Feeder()
    backoff = 1.0
    while True:
        try:
            with db.connect() as data, psycopg.connect(trader_dsn(), autocommit=True) as conn:
                backoff = 1.0
                while True:
                    if feed:
                        feeder.run(data, conn)
                    for sid in S.active_ids(conn):
                        try:
                            what = process(conn, sid)
                        except psycopg.OperationalError:
                            raise
                        except Exception as e:             # noqa: BLE001 -- one session never stops the rest
                            conn.rollback()
                            _log(f"session {sid} ERR {type(e).__name__}: {e}\n{traceback.format_exc()[-600:]}")
                            continue
                        if what:
                            _log(f"session {sid}: {what}")
                    conn.commit()
                    if once:
                        return
                    time.sleep(poll)
        except psycopg.OperationalError as e:
            _log(f"database unavailable ({str(e).strip()[:100]}); retrying in {backoff:.0f}s")
            time.sleep(backoff)
            backoff = min(backoff * 2, 60.0)
