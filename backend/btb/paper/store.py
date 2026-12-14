"""Postgres for paper trading. Only the trader writes orders, fills and equity.

Every write for one processed bar happens in the caller's transaction: the
session row (locked FOR UPDATE SKIP LOCKED, so two traders never process one
session at once), its new ledger, fills, the order the close produced, equity
and events. Commit or nothing. On top of that, `paper_orders.idempotency_key`
and `UNIQUE (order_id, fill_sequence)` refuse a duplicate even if a bug ever
tried to write the same bar twice.
"""
from __future__ import annotations

import json

from psycopg.rows import dict_row

from .step import Bar, Ledger, Order, Outcome

ACTIVE = ("waiting", "running", "paused", "held", "stopping")


def active_ids(conn) -> list[int]:
    with conn.cursor() as cur:
        cur.execute("SELECT id FROM paper_sessions WHERE status = ANY(%s) ORDER BY id", (list(ACTIVE),))
        return [r[0] for r in cur.fetchall()]


def active_series(conn) -> list[dict]:
    """The distinct (symbol, timeframe) the trader needs fresh bars for."""
    with conn.cursor(row_factory=dict_row) as cur:
        cur.execute("SELECT DISTINCT symbol, timeframe, asset_class FROM paper_sessions "
                    "WHERE status IN ('waiting','running','held') "
                    "OR (status = 'paused' AND reason LIKE 'data stale%%')")
        return cur.fetchall()


def lock(conn, session_id: int) -> dict | None:
    with conn.cursor(row_factory=dict_row) as cur:
        cur.execute("SELECT * FROM paper_sessions WHERE id = %s FOR UPDATE SKIP LOCKED", (session_id,))
        return cur.fetchone()


def ledger_of(s: dict) -> Ledger:
    return Ledger(cash=float(s["cash"]), position=float(s["position"]), last_target=float(s["last_target"]),
                  peak=float(s["peak_equity"]), status=s["status"], reason=s["reason"],
                  last_bar_ts=None if s["last_bar_ts"] is None else int(s["last_bar_ts"]))


def pending(conn, session_id: int) -> list[Order]:
    with conn.cursor(row_factory=dict_row) as cur:
        cur.execute("SELECT id, signal_bar_ts, target, reduce_only, reason FROM paper_orders "
                    "WHERE session_id = %s AND status = 'pending' ORDER BY id", (session_id,))
        return [Order(id=r["id"], signal_bar_ts=int(r["signal_bar_ts"]), target=float(r["target"]),
                      reduce_only=r["reduce_only"], reason=r["reason"]) for r in cur.fetchall()]


def source_of(conn, symbol: str, timeframe: str) -> tuple[str, int | None] | None:
    """The series' source and its newest COMPLETE bar (open time)."""
    with conn.cursor() as cur:
        cur.execute("SELECT source, last_ts FROM series WHERE symbol=%s AND timeframe=%s "
                    "ORDER BY row_count DESC LIMIT 1", (symbol, timeframe))
        r = cur.fetchone()
        return (r[0], None if r[1] is None else int(r[1])) if r else None


def closed_bars(conn, source: str, symbol: str, timeframe: str, *, after: int | None,
                at_least: int | None, through: int, limit: int = 2000) -> list[Bar]:
    """Raw closed bars with after < ts <= through (or ts >= at_least), oldest first.

    Raw prices: fills and marks are what the market printed. The signal comes
    from the backtest's own (possibly adjusted) series, in signal.py.
    """
    lo, op = (after, ">") if after is not None else (at_least, ">=")
    with conn.cursor() as cur:
        cur.execute(f"SELECT ts, open, high, low, close FROM bars WHERE source=%s AND symbol=%s "
                    f"AND timeframe=%s AND NOT partial AND ts {op} %s AND ts <= %s ORDER BY ts LIMIT %s",
                    (source, symbol, timeframe, lo, through, limit))
        return [Bar(int(r[0]), float(r[1]), float(r[2]), float(r[3]), float(r[4])) for r in cur.fetchall()]


def bar_at(conn, source: str, symbol: str, timeframe: str, ts: int) -> Bar | None:
    with conn.cursor() as cur:
        cur.execute("SELECT ts, open, high, low, close FROM bars WHERE source=%s AND symbol=%s "
                    "AND timeframe=%s AND ts=%s", (source, symbol, timeframe, ts))
        r = cur.fetchone()
        return Bar(int(r[0]), float(r[1]), float(r[2]), float(r[3]), float(r[4])) if r else None


def bars_between(conn, source: str, symbol: str, timeframe: str, a: int, b: int) -> int:
    """Closed bars strictly between two open times: how many were skipped."""
    with conn.cursor() as cur:
        cur.execute("SELECT count(*) FROM bars WHERE source=%s AND symbol=%s AND timeframe=%s "
                    "AND NOT partial AND ts > %s AND ts < %s", (source, symbol, timeframe, a, b))
        return int(cur.fetchone()[0])


def set_due(conn, session_id: int, due: int) -> None:
    with conn.cursor() as cur:
        cur.execute("UPDATE paper_sessions SET next_due_ts=%s WHERE id=%s AND next_due_ts IS DISTINCT FROM %s",
                    (due, session_id, due))


def set_start(conn, session_id: int, bar: Bar) -> None:
    with conn.cursor() as cur:
        cur.execute("UPDATE paper_sessions SET trade_start_ts=%s, start_px=%s, updated_at=now() "
                    "WHERE id=%s", (bar.ts, bar.open, session_id))


def event(conn, session_id: int, ts: int, kind: str, message: str, meta: dict | None = None) -> None:
    with conn.cursor() as cur:
        cur.execute("INSERT INTO paper_events (session_id, ts, kind, message, meta) VALUES (%s,%s,%s,%s,%s)",
                    (session_id, ts, kind, message, json.dumps(meta) if meta else None))


def set_status(conn, session_id: int, status: str, reason: str | None) -> None:
    with conn.cursor() as cur:
        cur.execute("UPDATE paper_sessions SET status=%s, reason=%s, updated_at=now() WHERE id=%s",
                    (status, reason, session_id))


def write(conn, session_id: int, out: Outcome, *, now: int, lag_s: float | None = None,
          stopped: bool = False) -> None:
    """Everything one processed bar changed. The caller commits."""
    L = out.ledger
    with conn.cursor() as cur:
        for o, rows in out.filled:
            oid = o.id
            if oid is None:      # a stop's own order, filled on the spot
                oid = _insert_order(cur, session_id, o, status="filled")
            else:
                cur.execute("UPDATE paper_orders SET status='filled', done_at=now() WHERE id=%s", (oid,))
            for r in rows:
                cur.execute("INSERT INTO paper_fills (order_id, session_id, fill_sequence, ts, ref, price, qty, fee, why) "
                            "VALUES (%s,%s,%s,%s,%s,%s,%s,%s,%s)",
                            (oid, session_id, r.seq, r.ts, r.ref, r.price, r.qty, r.fee, r.why))
                verb = "Bought" if r.qty > 0 else "Sold"
                cur.execute("INSERT INTO paper_events (session_id, ts, kind, message) VALUES (%s,%s,'fill',%s)",
                            (session_id, r.ts, f"{verb} {abs(r.qty):.6g} at {r.price:.6g} ({r.why})."))
        for o in out.cancelled:
            if o.id is not None:
                cur.execute("UPDATE paper_orders SET status='cancelled', done_at=now() WHERE id=%s", (o.id,))
        if out.order is not None and not any(o is out.order for o, _ in out.filled):
            _insert_order(cur, session_id, out.order, status="pending")
        if out.equity:
            e = out.equity
            cur.execute("INSERT INTO paper_equity (session_id, bar_ts, cash, position, mark, equity, hold) "
                        "VALUES (%s,%s,%s,%s,%s,%s,%s) ON CONFLICT (session_id, bar_ts) DO NOTHING",
                        (session_id, e["bar_ts"], e["cash"], e["position"], e["mark"], e["equity"], e["hold"]))
        for kind, msg in out.events:
            cur.execute("INSERT INTO paper_events (session_id, ts, kind, message) VALUES (%s,%s,%s,%s)",
                        (session_id, now, kind, msg))
        cur.execute("UPDATE paper_sessions SET cash=%s, position=%s, last_target=%s, peak_equity=%s, "
                    "status=%s, reason=%s, last_bar_ts=%s, lag_s=COALESCE(%s, lag_s), "
                    "stopped_ts=CASE WHEN %s THEN %s ELSE stopped_ts END, updated_at=now() WHERE id=%s",
                    (L.cash, L.position, L.last_target, L.peak, L.status, L.reason, L.last_bar_ts, lag_s,
                     stopped, now, session_id))


def _insert_order(cur, session_id: int, o: Order, *, status: str) -> int:
    key = f"{session_id}:{o.signal_bar_ts}:{'stop' if o.reason == 'stop & flatten' else 'close'}"
    cur.execute("INSERT INTO paper_orders (session_id, signal_bar_ts, target, reduce_only, reason, status, "
                "idempotency_key, done_at) VALUES (%s,%s,%s,%s,%s,%s,%s, CASE WHEN %s = 'filled' THEN now() END) "
                "RETURNING id",
                (session_id, o.signal_bar_ts, o.target, o.reduce_only, o.reason, status, key, status))
    return cur.fetchone()[0]


def set_delay(conn, symbol: str, timeframe: str, delay_s: float) -> None:
    with conn.cursor() as cur:
        cur.execute("UPDATE paper_sessions SET data_delay_s=%s WHERE symbol=%s AND timeframe=%s "
                    "AND status = ANY(%s)", (delay_s, symbol, timeframe, list(ACTIVE)))
