'use client';

import { useSyncExternalStore } from 'react';

import type { Band } from './types';

/* Paper trading: a session is one successful test's exact script, settings,
 * market and costs, frozen, trading incoming bars with its own $1,000 of
 * paper money (plan: .lavish/week9-12-paper-trading.html, sections 4-5).
 *
 * The trader process (backend/btb/paper) trades; /api/paper records what to
 * trade and reads the results back (lib/paperServer.ts). This module is the
 * client side: the types, the numbers and words derived from a session, and a
 * small store the Paper room reads, refreshed while it is open. */

export type PaperStatus = 'waiting' | 'running' | 'paused' | 'held' | 'halted' | 'stopping' | 'stopped';
export type FillMode = 'sim_bar' | 'sim_quote';

export type PaperFill = {
  ts: number;               // the bar it filled on: its open time (Bar.ts)
  signalTs: number;         // the closed bar whose signal it acts on (its open time)
  side: 'buy' | 'sell';
  qty: number;              // base units, unsigned
  ref: number;              // reference price: the bar's open, or the quote
  price: number;            // after adverse slippage
  fee: number;
  why: string;              // 'enter long', 'exit', 'stop & flatten', ...
};

export type PaperEvent = {
  ts: number;
  kind: 'start' | 'fill' | 'pause' | 'resume' | 'stale' | 'error' | 'hold' | 'flag' | 'stop' | 'info';
  message: string;
};

/* One point per processed bar, at that bar's open time (Bar.ts), valued at its close. */
export type PaperCurve = {
  ts: number[];
  equity: number[];
  bh: number[];             // $1,000 held from the session's start
  lo?: number[];            // the 5-95% reference band, when the test gives one
  hi?: number[];
};

export type PaperSession = {
  id: number;
  testId: number;           // the successful run it was started from
  title: string;
  symbol: string;
  base: string;             // 'BTC', 'SPY': what a position is counted in
  crypto: boolean;
  timeframe: string;
  params: Record<string, number>;
  labels: Record<string, string>;
  score: number | null;
  band: Band | null;
  unscored: boolean;
  capital: number;
  startedTs: number;
  startPx: number | null;   // the price at the start: $1,000 on the chart's overlay scale
  mode: FillMode;
  commissionPct: number;
  slippageBps: number;
  costText: string;         // the test's costs, in the words its page uses
  feed: string;             // where bars (and quotes) come from
  status: PaperStatus;
  reason: string | null;    // why it is paused / held / halted
  curve: PaperCurve;
  cash: number;
  qty: number;              // signed base units
  avgPx: number | null;
  mark: number;             // last processed close
  fills: PaperFill[];
  events: PaperEvent[];
  lastBarTs: number | null; // close time of the newest processed bar
  endTs: number | null;     // stopped: when. The chart's candles end there
  nextBarTs: number;        // when the next bar closes
  delaySec: number;         // bar close -> available, last measured
  marketOpen: boolean;
  ddLimitPct: number;       // HOLD past this drawdown
  backtestDdPct: number | null;
};

export const TF_SEC: Record<string, number> = { '5m': 300, '15m': 900, '30m': 1800, '1h': 3600, '4h': 14400, '1d': 86400 };

/* -- derived numbers ------------------------------------------------------- */

export const equityOf = (s: PaperSession) => s.cash + s.qty * s.mark;
export const returnPct = (s: PaperSession) => (equityOf(s) / s.capital - 1) * 100;
export const holdPct = (s: PaperSession) => {
  const bh = s.curve.bh;
  return bh.length ? (bh[bh.length - 1] / s.capital - 1) * 100 : 0;
};
export function maxDdPct(s: PaperSession): number {
  let peak = -Infinity, dd = 0;
  for (const v of s.curve.equity) { peak = Math.max(peak, v); dd = Math.max(dd, 1 - v / peak); }
  return dd * 100;
}
export const tradeCount = (s: PaperSession) => s.fills.filter((f) => f.why.startsWith('enter')).length;

/* Below the reference band for the last 20 bars: a flag on the card, never a stop. */
export function offScript(s: PaperSession): boolean {
  const { equity, lo } = s.curve;
  if (!lo || equity.length < 20) return false;
  for (let i = equity.length - 20; i < equity.length; i++) if (equity[i] >= lo[i]) return false;
  return true;
}

export function positionText(s: PaperSession): string {
  if (!s.qty) return 'Flat';
  const q = Math.abs(s.qty);
  const n = s.crypto ? q.toLocaleString('en-US', { maximumSignificantDigits: 3 }) : q.toFixed(q >= 10 ? 1 : 2);
  return `${s.qty > 0 ? 'Long' : 'Short'} ${n} ${s.base}`;
}

/* The test's own costs, in its own words: a script may charge ticks, not bps. */
export function fillNote(s: Pick<PaperSession, 'mode' | 'costText' | 'feed'>): string {
  return s.mode === 'sim_quote'
    ? `Simulated fills at ${s.feed}’s live ask for buys and bid for sells, plus ${s.costText}.`
    : `Simulated fills at the next bar’s open, plus ${s.costText}.`;
}

/* The one-line state a card and the page header show. */
export function stateLine(s: PaperSession, now = Date.now() / 1000): { text: string; tone: '' | 'warn' | 'bad' } {
  switch (s.status) {
    case 'waiting': return { text: `Waiting for the first ${s.timeframe} bar · closes ${clock(s.nextBarTs, now)}`, tone: '' };
    case 'paused': return { text: `Paused: ${s.reason ?? 'by you'}`, tone: 'warn' };
    case 'held': return { text: `Holding: ${s.reason ?? 'drawdown limit'}`, tone: 'warn' };
    case 'halted': return { text: `Halted: ${s.reason ?? 'ledger check failed'}`, tone: 'bad' };
    case 'stopping': return { text: 'Stopping: selling at the newest close', tone: 'warn' };
    case 'stopped': return { text: `Stopped ${ago(s.endTs ?? s.lastBarTs ?? s.startedTs, now)}`, tone: '' };
    default:
      if (!s.marketOpen) return { text: `Market closed · resumes ${clock(s.nextBarTs, now)}`, tone: '' };
      // A daily bar is days old by design; say which bar it is instead.
      return { text: `Next check ${clock(s.nextBarTs, now)} · ${(TF_SEC[s.timeframe] ?? 0) >= 86400
        ? `last bar ${clock(s.lastBarTs ?? now, now)}` : `data ${ago(s.lastBarTs ?? now, now, 'old')}`}`, tone: '' };
  }
}

/* "16:00" today, "Tue 06:30" this week, "12 Nov" beyond. Local time. */
export function clock(ts: number, now = Date.now() / 1000): string {
  const d = new Date(ts * 1000), n = new Date(now * 1000);
  const hm = d.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });
  if (d.toDateString() === n.toDateString()) return hm;
  if (Math.abs(ts - now) < 6 * 86400) return `${d.toLocaleDateString('en-GB', { weekday: 'short' })} ${hm}`;
  return d.toLocaleDateString('en-GB', { day: 'numeric', month: 'short' });
}

export function ago(ts: number, now = Date.now() / 1000, suffix = 'ago'): string {
  const s = Math.max(0, now - ts);
  const v = s < 90 ? `${Math.round(s)} s` : s < 5400 ? `${Math.round(s / 60)} min` : s < 129600 ? `${Math.round(s / 3600)} h` : `${Math.round(s / 86400)}d`;
  return `${v} ${suffix}`;
}

export function stamp(ts: number): string {
  return new Date(ts * 1000).toLocaleString('en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
}

/* A bar's time for this timeframe. Daily bars open at 00:00 UTC, which local
 * time would show as the evening before: they get their UTC date alone. */
export function when(ts: number, timeframe: string): string {
  return (TF_SEC[timeframe] ?? 0) >= 86400
    ? new Date(ts * 1000).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', timeZone: 'UTC' })
    : stamp(ts);
}

/* -- the store ------------------------------------------------------------- */

const POLL_MS = 15_000;
type Snap = { sessions: PaperSession[]; loading: boolean; error: string | null };
let snap: Snap = { sessions: [], loading: true, error: null };
const listeners = new Set<() => void>();
let timer: ReturnType<typeof setTimeout> | null = null;
const set = (next: Partial<Snap>) => { snap = { ...snap, ...next }; listeners.forEach((l) => l()); };

export async function refreshPaper(): Promise<void> {
  try {
    const res = await fetch('/api/paper', { cache: 'no-store' });
    if (res.status === 401) { window.location.href = '/login'; return; }
    if (!res.ok) throw new Error((await res.json().catch(() => null))?.error ?? 'Could not load paper sessions');
    set({ sessions: (await res.json()).sessions as PaperSession[], loading: false, error: null });
  } catch (e) {
    set({ loading: false, error: (e as Error).message });
  }
}

function loop() {
  timer = setTimeout(async () => {
    if (document.visibilityState === 'visible') await refreshPaper();
    if (listeners.size) loop();
  }, POLL_MS);
}

const subscribe = (l: () => void) => {
  listeners.add(l);
  if (listeners.size === 1) { refreshPaper(); loop(); }
  return () => {
    listeners.delete(l);
    if (!listeners.size && timer) { clearTimeout(timer); timer = null; }
  };
};
const SERVER: Snap = { sessions: [], loading: true, error: null };

export function usePaperSessions(): Snap {
  return useSyncExternalStore(subscribe, () => snap, () => SERVER);
}

export type Action = 'pause' | 'resume' | 'stop' | 'remove';

/* A control; returns an error message, or null when it worked. */
export async function act(id: number, action: Action): Promise<string | null> {
  const res = await fetch(`/api/paper/${id}`, {
    method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ action }),
  });
  const out = await res.json().catch(() => ({}));
  await refreshPaper();
  return res.ok ? null : out.error ?? 'That did not work';
}

export type StartRequest = Pick<PaperSession,
  'testId' | 'title' | 'symbol' | 'timeframe' | 'params' | 'labels' | 'score' | 'band' | 'unscored'
  | 'commissionPct' | 'slippageBps' | 'costText'>;

/* POST /api/paper: the server freezes the test's script, settings and costs itself. */
export async function startSession(testId: number): Promise<{ id: number } | { error: string }> {
  const res = await fetch('/api/paper', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ testId }),
  });
  const out = await res.json().catch(() => ({}));
  if (!res.ok) return { error: out.error ?? 'Could not start it' };
  await refreshPaper();
  return { id: out.id as number };
}
