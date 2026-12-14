import { Prisma } from '@prisma/client';

import { prisma } from './db';
import type { PaperEvent, PaperFill, PaperSession, PaperStatus } from './paper';

/* Paper sessions, as the Paper room and the MCP tools read and start them.
 *
 * The web app may create a session, pause, resume or ask it to stop, and
 * remove a stopped one. It never writes orders, fills or equity: those are
 * the trader's (backend/btb/paper), which also flattens a session asked to
 * stop. Plain parameterised SQL here, not Prisma models: the tables are
 * defined in backend/btb/schema.sql like every other, and this keeps them out
 * of the generated client.
 */

export const MAX_ACTIVE = 10;
const TF: Record<string, number> = { '5m': 300, '15m': 900, '30m': 1800, '1h': 3600, '4h': 14400, '1d': 86400 };
const FEED: Record<string, string> = { crypto: 'Bitstamp', equity: 'Yahoo Finance' };
const ACTIVE = ['waiting', 'running', 'paused', 'held', 'stopping'];

type Row = Record<string, any>;
const num = (v: unknown) => (v == null ? null : Number(v));

/* -- reading ------------------------------------------------------------------- */

export async function listSessions(userId: string, id?: number): Promise<PaperSession[]> {
  const rows = await prisma.$queryRaw<Row[]>`
    SELECT p.*, s.spec AS spec
    FROM paper_sessions p JOIN strategies s ON s.id = p.strategy_id
    WHERE p.user_id = ${userId}::uuid ${id != null ? Prisma.sql`AND p.id = ${id}` : Prisma.empty}
    ORDER BY p.id DESC LIMIT 100`;
  if (!rows.length) return [];
  const ids = rows.map((r) => r.id as bigint);
  const [eq, fills, events] = await Promise.all([
    prisma.$queryRaw<Row[]>`SELECT session_id, bar_ts, equity, hold, mark FROM paper_equity
                            WHERE session_id = ANY(${ids}) ORDER BY session_id, bar_ts`,
    prisma.$queryRaw<Row[]>`SELECT f.*, o.signal_bar_ts FROM paper_fills f JOIN paper_orders o ON o.id = f.order_id
                            WHERE f.session_id = ANY(${ids}) ORDER BY f.session_id, f.ts, f.id`,
    prisma.$queryRaw<Row[]>`SELECT session_id, ts, kind, message FROM paper_events
                            WHERE session_id = ANY(${ids}) ORDER BY session_id, id`,
  ]);
  const group = <T,>(xs: Row[], f: (r: Row) => T) => {
    const m = new Map<number, T[]>();
    for (const r of xs) { const k = Number(r.session_id); m.set(k, [...(m.get(k) ?? []), f(r)]); }
    return m;
  };
  const curves = group(eq, (r) => r);
  const fillsBy = group(fills, (r): PaperFill => ({
    ts: Number(r.ts), signalTs: Number(r.signal_bar_ts), side: Number(r.qty) > 0 ? 'buy' : 'sell',
    qty: Math.abs(Number(r.qty)), ref: Number(r.ref), price: Number(r.price), fee: Number(r.fee), why: r.why,
  }));
  const eventsBy = group(events, (r): PaperEvent => ({ ts: Number(r.ts), kind: r.kind, message: r.message }));
  return rows.map((r) => shape(r, curves.get(Number(r.id)) ?? [], fillsBy.get(Number(r.id)) ?? [],
    eventsBy.get(Number(r.id)) ?? []));
}

function shape(r: Row, eq: Row[], fills: PaperFill[], events: PaperEvent[]): PaperSession {
  const step = TF[r.timeframe] ?? 3600;
  const crypto = r.asset_class !== 'equity';
  const last = eq[eq.length - 1];
  const now = Math.floor(Date.now() / 1000);
  const lastClose = r.last_bar_ts == null ? null : Number(r.last_bar_ts) + step;
  return {
    id: Number(r.id), testId: Number(r.source_job_id), title: r.title, symbol: r.symbol,
    base: String(r.symbol).split('/')[0], crypto, timeframe: r.timeframe,
    params: r.params ?? {}, labels: r.spec?.labels ?? {},
    score: r.score == null ? null : Math.round(Number(r.score)), band: r.band ?? null, unscored: !!r.unscored,
    capital: Number(r.initial_capital), startedTs: Number(r.trade_start_ts ?? r.started_ts),
    startPx: num(r.start_px), mode: r.execution_mode,
    commissionPct: Number(r.config?.costs?.commission_pct ?? r.config?.costs?.commission_value ?? 0),
    slippageBps: Number(r.config?.costs?.slippage_bps ?? 0),
    costText: costPhrase(r.config?.costs), feed: FEED[r.asset_class] ?? r.asset_class,
    status: r.status as PaperStatus, reason: r.reason ?? null,
    curve: { ts: eq.map((e) => Number(e.bar_ts)), equity: eq.map((e) => Number(e.equity)), bh: eq.map((e) => Number(e.hold)) },
    cash: Number(r.cash), qty: Number(r.position), avgPx: null, mark: last ? Number(last.mark) : 0,
    fills, events, lastBarTs: lastClose, endTs: num(r.stopped_ts),
    nextBarTs: r.next_due_ts != null ? Number(r.next_due_ts) : Math.ceil(now / step) * step,
    delaySec: Number(r.data_delay_s ?? 0), marketOpen: crypto || nyseOpen(now),
    ddLimitPct: Number(r.dd_limit_pct), backtestDdPct: num(r.backtest_dd_pct),
  };
}

/* The test's costs in the words its page uses (TestView's costPhrase). */
function costPhrase(c: any): string {
  if (c?.source === 'script') {
    const comm = c.commission_type === 'percent' || c.commission_type == null
      ? `${c.commission_value ?? 0}% commission` : `${c.commission_value ?? 0} ${c.commission_type} commission`;
    return `the script’s own ${comm} + ${c.slippage_ticks ?? 0} ticks slippage`;
  }
  return `${c?.commission_pct ?? 0}% commission + ${c?.slippage_bps ?? 0} bps slippage`;
}

/* Regular NYSE hours, for the "market closed" line only (the trader itself
 * uses the real calendar, holidays included). */
function nyseOpen(now: number): boolean {
  const ny = new Date(new Date(now * 1000).toLocaleString('en-US', { timeZone: 'America/New_York' }));
  const m = ny.getHours() * 60 + ny.getMinutes();
  return ny.getDay() > 0 && ny.getDay() < 6 && m >= 570 && m < 960;
}

/* -- starting one ------------------------------------------------------------- */

type Started = { ok: true; id: number } | { ok: false; error: string; status: number };

/* Any successfully finished test can start a session: no score or verdict is
 * required. What it freezes: the exact strategy row (rows are never edited),
 * the settings, market, adjustment and costs the test ran with. */
export async function startSession(userId: string, testId: number): Promise<Started> {
  const job = await prisma.jobs.findFirst({
    where: { id: BigInt(testId), user_id: userId, kind: 'backtest', status: 'done' },
    select: { id: true, payload: true, result: true },
  });
  if (!job) return { ok: false, error: `No finished test ${testId} on this account`, status: 404 };
  const p = job.payload as any, r = job.result as any;
  if (r?.language !== 'pine') {
    return { ok: false, error: 'This test was made with the retired JSON format and cannot run again', status: 400 };
  }
  const active = await prisma.$queryRaw<{ n: bigint }[]>`
    SELECT count(*) AS n FROM paper_sessions WHERE user_id = ${userId}::uuid AND status = ANY(${ACTIVE})`;
  if (Number(active[0].n) >= MAX_ACTIVE) {
    return { ok: false, error: `You already have ${MAX_ACTIVE} paper sessions running. Stop one first.`, status: 409 };
  }
  const strategy = p.strategy_id
    ? await prisma.strategies.findFirst({ where: { id: p.strategy_id, user_id: userId } })
    : await prisma.strategies.findFirst({
      where: { user_id: null, name: p.strategy, language: 'pine', source_sha: r.source_sha },
      orderBy: { created_at: 'desc' },
    });
  if (!strategy) return { ok: false, error: 'The script this test ran is no longer stored', status: 410 };
  const uni = await prisma.universe.findUnique({ where: { symbol: r.symbol } });
  if (!uni) return { ok: false, error: `${r.symbol} is no longer in the universe`, status: 400 };

  // Its score, if its sweep produced one. Low or missing is information, not a gate.
  const sweeps = await prisma.jobs.findMany({
    where: { user_id: userId, kind: 'sweep', id: { gt: job.id } },
    orderBy: { id: 'asc' }, take: 20, select: { payload: true, result: true, status: true },
  });
  const sw = sweeps.find((s) => (s.payload as any)?.backtest === testId) ?? null;
  const v = (sw?.result as any)?.verdict;
  const scored = sw?.status === 'done' && typeof v?.score === 'number';
  const dd = r?.metrics?.test?.max_dd_pct;
  const ddLimit = typeof dd === 'number' && dd > 0 ? Math.max(10, Math.min(60, Math.round(dd * 15) / 10)) : 25;
  const title = (strategy.spec as any)?.title ?? strategy.name;
  const now = Math.floor(Date.now() / 1000);
  const rows = await prisma.$queryRaw<{ id: bigint }[]>`
    INSERT INTO paper_sessions (user_id, source_job_id, strategy_id, title, symbol, timeframe, asset_class, adjust,
      params, costs, config, score, band, unscored, backtest_dd_pct, dd_limit_pct, started_ts, cash, peak_equity)
    VALUES (${userId}::uuid, ${job.id}, ${strategy.id}::uuid, ${title}, ${r.symbol}, ${r.timeframe},
      ${uni.asset_class}, ${r.adjust ?? 'none'}, ${JSON.stringify(r.params ?? {})}::jsonb,
      ${JSON.stringify(p.costs ?? {})}::jsonb, ${JSON.stringify(r.config ?? {})}::jsonb,
      ${scored ? v.score : null}, ${scored ? v.band : null}, ${(sw?.result as any)?.scored === false},
      ${typeof dd === 'number' ? dd : null}, ${ddLimit}, ${now}, 1000, 1000)
    RETURNING id`;
  const id = Number(rows[0].id);
  await event(id, now, 'start', `Started from test #${testId} with $1,000 of paper money.`);
  return { ok: true, id };
}

/* -- controls -------------------------------------------------------------------- */

export type Action = 'pause' | 'resume' | 'stop' | 'remove';
type Done = { ok: true } | { ok: false; error: string; status: number };

export async function control(userId: string, id: number, action: Action): Promise<Done> {
  const [s] = await prisma.$queryRaw<Row[]>`
    SELECT id, status, cash, position, last_bar_ts FROM paper_sessions WHERE id = ${id} AND user_id = ${userId}::uuid`;
  if (!s) return { ok: false, error: `No paper session ${id} on this account`, status: 404 };
  const now = Math.floor(Date.now() / 1000);
  const st = s.status as PaperStatus | 'stopping';
  const no = (why: string) => ({ ok: false as const, error: why, status: 409 });
  if (action === 'pause') {
    if (!['waiting', 'running', 'held'].includes(st)) return no(`It is ${st}; only a running session can be paused`);
    await prisma.$executeRaw`UPDATE paper_sessions SET status='paused', reason='by you', updated_at=now() WHERE id=${id}`;
    await event(id, now, 'pause', 'Paused by you. No new orders; the position is kept.');
  } else if (action === 'resume') {
    if (!['paused', 'held'].includes(st)) return no(`It is ${st}; only a paused or held session can resume`);
    // Resuming a hold resets the drawdown baseline, or the same limit would hold it again on the next bar.
    const [m] = await prisma.$queryRaw<Row[]>`SELECT equity FROM paper_equity WHERE session_id=${id} ORDER BY bar_ts DESC LIMIT 1`;
    const next = s.last_bar_ts == null ? 'waiting' : 'running';
    await prisma.$executeRaw`UPDATE paper_sessions SET status=${next}, reason=NULL, updated_at=now(),
      peak_equity = CASE WHEN ${st === 'held'} THEN ${m ? Number(m.equity) : Number(s.cash)} ELSE peak_equity END
      WHERE id=${id}`;
    await event(id, now, 'resume', st === 'held'
      ? 'Resumed by you. Drawdown is measured from here on.' : 'Resumed by you. It acts again from the next bar that closes.');
  } else if (action === 'stop') {
    if (!ACTIVE.includes(st) || st === 'stopping') return no(`It is already ${st}`);
    if (Number(s.position) === 0) {
      await prisma.$executeRaw`UPDATE paper_sessions SET status='stopped', reason=NULL, stopped_ts=${now}, updated_at=now() WHERE id=${id}`;
      await prisma.$executeRaw`UPDATE paper_orders SET status='cancelled', done_at=now() WHERE session_id=${id} AND status='pending'`;
      await event(id, now, 'stop', 'Stopped by you.');
    } else {
      // Holding something: the trader sells it at the newest close, then marks it stopped.
      await prisma.$executeRaw`UPDATE paper_sessions SET status='stopping', updated_at=now() WHERE id=${id}`;
    }
  } else if (action === 'remove') {
    if (st !== 'stopped') return no('Stop it before removing it');
    await prisma.$executeRaw`DELETE FROM paper_sessions WHERE id=${id}`;
  }
  return { ok: true };
}

async function event(id: number, ts: number, kind: string, message: string) {
  await prisma.$executeRaw`INSERT INTO paper_events (session_id, ts, kind, message) VALUES (${id}, ${ts}, ${kind}, ${message})`;
}
