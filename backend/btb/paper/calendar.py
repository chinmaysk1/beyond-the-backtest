"""When a bar closes, on 24/7 crypto and on the real NYSE calendar (holidays,
early closes), for the paper trader's stale-data guard.

Equity bars are stamped two ways, and the session day is read accordingly:
an intraday bar at its real UTC open (14:30 is 09:30 New York), a daily bar
at 00:00 UTC on its session date. Reading a daily stamp in New York time
would put it on the evening before.
"""
from __future__ import annotations

from datetime import date
from functools import lru_cache

import pandas as pd

from ..data.bars import tf_seconds


@lru_cache(maxsize=8)
def _calendar(year: int):
    import exchange_calendars as xcals
    return xcals.get_calendar("XNYS", start=f"{year - 1}-01-01", end=f"{year + 1}-12-31")


def _day(ts: int, timeframe: str) -> date:
    stamp = pd.Timestamp(ts, unit="s", tz="UTC")
    return stamp.date() if tf_seconds(timeframe) >= 86400 else stamp.tz_convert("America/New_York").date()


def _session(ts: int, timeframe: str):
    d = _day(ts, timeframe)
    cal = _calendar(d.year)
    return cal, cal.date_to_session(d.isoformat(), direction="next")


def _close(cal, session) -> int:
    return int(cal.session_close(session).timestamp())


def _open(cal, session) -> int:
    return int(cal.session_open(session).timestamp())


def bar_close(ts: int, timeframe: str, asset: str) -> int:
    """When the bar that opened at `ts` closes."""
    step = tf_seconds(timeframe)
    if asset != "equity":
        return ts + step
    cal, s = _session(ts, timeframe)
    end = _close(cal, s)
    return end if step >= 86400 else min(ts + step, end)


def next_close(ts: int, timeframe: str, asset: str) -> int:
    """When the bar AFTER the one that opened at `ts` closes."""
    step = tf_seconds(timeframe)
    if asset != "equity":
        return ts + 2 * step
    cal, s = _session(ts, timeframe)
    if step >= 86400:
        return _close(cal, cal.next_session(s))
    end = _close(cal, s)
    close = min(ts + step, end)
    if close < end:
        return min(close + step, end)
    nxt = cal.next_session(s)
    return min(_open(cal, nxt) + step, _close(cal, nxt))
