"""The trader against a real Postgres: one transaction per bar, restart safety,
stop and the stale-data guard (btb.paper.trader.process).

Needs a THROWAWAY database: set BTB_TEST_DSN to one (the schema is created
in it). Skipped otherwise -- never point it at the project database. The
script is replaced by a target function, so this runs without PineForge.
"""
from __future__ import annotations

import os
import uuid
from pathlib import Path

import pytest

psycopg = pytest.importorskip("psycopg")
DSN = os.environ.get("BTB_TEST_DSN")
if not DSN:
    pytest.skip("BTB_TEST_DSN is not set (a throwaway Postgres)", allow_module_level=True)

from btb.paper import store as S          # noqa: E402
from btb.paper import trader as T         # noqa: E402

SCHEMA = Path(__file__).resolve().parents[1] / "btb" / "schema.sql"
STEP = 3600
T0 = 1_790_000_000 // STEP * STEP


@pytest.fixture()
def conn():
    with psycopg.connect(DSN, autocommit=True) as c:
        c.execute("DROP SCHEMA public CASCADE; CREATE SCHEMA public;")
        c.execute(SCHEMA.read_text())
        yield c


def seed(c, bars: int, *, status="waiting", started=T0 + 1):
    uid, sid = uuid.uuid4(), uuid.uuid4()
    c.execute("INSERT INTO users (id, username) VALUES (%s, 'tester')", (uid,))
    c.execute("INSERT INTO strategies (id, user_id, name, spec, spec_sha, language, source, source_sha) "
              "VALUES (%s, %s, 'x', '{}', 'x', 'pine', '//', 'x')", (sid, uid))
    job = c.execute("INSERT INTO jobs (user_id, kind, payload, status) VALUES (%s, 'backtest', '{}', 'done') "
                    "RETURNING id", (uid,)).fetchone()[0]
    add_bars(c, 0, bars)
    return c.execute(
        "INSERT INTO paper_sessions (user_id, source_job_id, strategy_id, title, symbol, timeframe, asset_class, "
        "params, config, status, started_ts, cash, peak_equity) VALUES (%s,%s,%s,'t','BTC/USD','1h','crypto','{}',"
        "'{\"costs\": {\"commission_pct\": 0.1, \"slippage_bps\": 5}}', %s, %s, 1000, 1000) RETURNING id",
        (uid, job, sid, status, started)).fetchone()[0]


def add_bars(c, i0: int, i1: int):
    for i in range(i0, i1):
        px = 100.0 + i
        c.execute("INSERT INTO bars (source, symbol, timeframe, ts, open, high, low, close, volume, partial) "
                  "VALUES ('crypto','BTC/USD','1h',%s,%s,%s,%s,%s,1,false) ON CONFLICT DO NOTHING",
                  (T0 + i * STEP, px, px + 1, px - 1, px + 0.5))
    last = T0 + (i1 - 1) * STEP
    c.execute("INSERT INTO series (source, symbol, timeframe, asset_class, last_ts, row_count) "
              "VALUES ('crypto','BTC/USD','1h','crypto',%s,%s) ON CONFLICT (source, symbol, timeframe) "
              "DO UPDATE SET last_ts = EXCLUDED.last_ts, row_count = EXCLUDED.row_count", (last, i1))


def count(c, table: str, sid: int) -> int:
    return c.execute(f"SELECT count(*) FROM {table} WHERE session_id=%s", (sid,)).fetchone()[0]


def session(c, sid):
    with c.cursor(row_factory=psycopg.rows.dict_row) as cur:
        return cur.execute("SELECT * FROM paper_sessions WHERE id=%s", (sid,)).fetchone()


LONG = lambda conn, s: 1.0          # noqa: E731 -- the script wants to be long


def now_after(i: int) -> int:
    return T0 + (i + 1) * STEP + 30


def test_first_bar_orders_and_the_next_one_fills(conn):
    sid = seed(conn, 3)                          # bars 0..2; started just after bar 0 opened
    assert T.process(conn, sid, now=now_after(2), target_fn=LONG)
    s = session(conn, sid)
    assert s["trade_start_ts"] == T0 + STEP      # the first bar that opened after the start
    assert s["status"] == "running" and s["last_bar_ts"] == T0 + 2 * STEP
    assert count(conn, "paper_fills", sid) == 0  # bars 1-2 had passed when it first ran: nothing back-filled
    add_bars(conn, 3, 4)
    T.process(conn, sid, now=now_after(3), target_fn=LONG)
    fill = conn.execute("SELECT ts, ref FROM paper_fills WHERE session_id=%s", (sid,)).fetchone()
    assert fill == (T0 + 3 * STEP, 103.0)         # bar 3's open
    assert count(conn, "paper_equity", sid) == 2


def test_a_crash_mid_write_leaves_nothing_and_the_retry_fills_once(conn, monkeypatch):
    sid = seed(conn, 2)
    T.process(conn, sid, now=now_after(1), target_fn=LONG)        # orders after bar 1
    add_bars(conn, 2, 3)
    real = S.write

    def crash(*a, **kw):
        real(*a, **kw)                                             # fills and session written...
        raise RuntimeError("killed")                               # ...then the process dies
    monkeypatch.setattr(S, "write", crash)
    with pytest.raises(RuntimeError):
        T.process(conn, sid, now=now_after(2), target_fn=LONG)
    assert count(conn, "paper_fills", sid) == 0                   # rolled back, all of it
    assert session(conn, sid)["last_bar_ts"] == T0 + STEP
    monkeypatch.setattr(S, "write", real)
    T.process(conn, sid, now=now_after(2), target_fn=LONG)
    T.process(conn, sid, now=now_after(2) + 5, target_fn=LONG)    # nothing new: a no-op
    assert count(conn, "paper_fills", sid) == 1
    assert conn.execute("SELECT count(*) FROM paper_orders WHERE session_id=%s", (sid,)).fetchone()[0] == 1


def test_downtime_fills_nothing_for_missed_bars(conn):
    sid = seed(conn, 2)
    T.process(conn, sid, now=now_after(1), target_fn=LONG)
    add_bars(conn, 2, 6)                                           # four bars close while it is down
    T.process(conn, sid, now=now_after(5), target_fn=LONG)
    assert count(conn, "paper_fills", sid) == 0
    assert conn.execute("SELECT status FROM paper_orders WHERE session_id=%s ORDER BY id", (sid,)).fetchall() \
        == [("cancelled",), ("pending",)]


def test_stop_flattens(conn):
    sid = seed(conn, 2)
    T.process(conn, sid, now=now_after(1), target_fn=LONG)
    add_bars(conn, 2, 3)
    T.process(conn, sid, now=now_after(2), target_fn=LONG)
    assert session(conn, sid)["position"] > 0
    conn.execute("UPDATE paper_sessions SET status='stopping' WHERE id=%s", (sid,))
    assert T.process(conn, sid, now=now_after(2) + 60, target_fn=LONG) == "stopped"
    s = session(conn, sid)
    assert s["status"] == "stopped" and s["position"] == 0 and s["stopped_ts"]
    assert count(conn, "paper_fills", sid) == 2


def test_stale_data_pauses_and_fresh_bars_resume(conn):
    sid = seed(conn, 2)
    T.process(conn, sid, now=now_after(1), target_fn=LONG)
    late = T0 + 3 * STEP + T.budget("1h") + 60                      # bar 2 never arrived
    assert T.process(conn, sid, now=late, target_fn=LONG) == "paused: stale"
    assert session(conn, sid)["reason"].startswith("data stale")
    add_bars(conn, 2, 3)
    T.process(conn, sid, now=late + 60, target_fn=LONG)
    assert session(conn, sid)["status"] == "running"


def test_user_pause_is_left_alone(conn):
    sid = seed(conn, 2)
    T.process(conn, sid, now=now_after(1), target_fn=LONG)
    conn.execute("UPDATE paper_sessions SET status='paused', reason='by you' WHERE id=%s", (sid,))
    add_bars(conn, 2, 3)
    assert T.process(conn, sid, now=now_after(2), target_fn=LONG) is None
    assert count(conn, "paper_fills", sid) == 0
