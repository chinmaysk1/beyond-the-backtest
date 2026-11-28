'use client';

import { useEffect, useMemo, useState } from 'react';

import { pct, price } from '../lib/format';
import {
  act, equityOf, fillNote, holdPct, maxDdPct, offScript, positionText, returnPct, stamp, stateLine, when,
  tradeCount, usePaperSessions, type Action, type PaperEvent, type PaperSession,
} from '../lib/paper';

import FilterPanel, { NO_FILTERS, type Filters, type Sort } from './FilterPanel';
import PaperChart, { dollars } from './PaperChart';
import ScoreRing from './ScoreRing';

/* The Paper room: every paper session as a card, and a session's own page.
 *
 * A session is a successful test's exact script and settings trading incoming
 * bars with $1,000 of paper money. Cards answer "how is it doing and is it
 * healthy"; the page adds the balance over time, every fill, what happened
 * and why, and the controls. Same glass, type and filters as Results.
 *
 * Until the trader and /api/paper exist, sessions are samples run over real
 * recent bars (lib/paper.ts). */

export default function PaperView({ open, setOpen, onOpenTest }: {
  open: number | null; setOpen: (id: number | null) => void; onOpenTest: (testId: number) => void;
}) {
  const { sessions, loading, error } = usePaperSessions();
  const now = useNow();
  // Kept here, not in the grid, so filters survive opening a session and coming back.
  const [f, setF] = useState<Filters>(NO_FILTERS);
  const s = open != null ? sessions.find((x) => x.id === open) : null;
  if (s) return <Session s={s} now={now} onBack={() => setOpen(null)} onOpenTest={onOpenTest} />;
  return <Grid sessions={sessions} loading={loading} error={error} now={now} onOpen={setOpen} f={f} setF={setF} />;
}

/* Times on screen ("next check 16:00 · data 3 min old") move on their own. */
function useNow(): number {
  const [now, setNow] = useState(() => Date.now() / 1000);
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now() / 1000), 30_000);
    return () => clearInterval(t);
  }, []);
  return now;
}

const TFS = ['5m', '15m', '30m', '1h', '4h', '1d'];
const STATUS: [string, string][] = [['running', 'Running'], ['attention', 'Needs a look'], ['stopped', 'Stopped']];
const statusOf = (s: PaperSession) =>
  s.status === 'stopped' ? 'stopped' : ['paused', 'held', 'halted'].includes(s.status) ? 'attention' : 'running';

function Grid({ sessions, loading, error, now, onOpen, f, setF }: {
  sessions: PaperSession[]; loading: boolean; error: string | null; now: number; onOpen: (id: number) => void;
  f: Filters; setF: (fn: (x: Filters) => Filters) => void;
}) {
  const active = sessions.filter((s) => s.status !== 'stopped');
  const attention = active.filter((s) => statusOf(s) === 'attention').length;
  const markets = useMemo(() => [...new Set(sessions.map((s) => s.symbol))], [sessions]);
  const tfs = useMemo(() => TFS.filter((x) => sessions.some((s) => s.timeframe === x)), [sessions]);
  const beat = (s: PaperSession) => s.curve.ts.length > 0 && returnPct(s) > holdPct(s);

  const shown = useMemo(() => {
    const q = f.q.trim().toLowerCase();
    const xs = sessions.filter((s) =>
      (!q || `${s.title} ${s.symbol}`.toLowerCase().includes(q))
      && (!f.markets.length || f.markets.includes(s.symbol))
      && (!f.tfs.length || f.tfs.includes(s.timeframe))
      && (!f.extra.length || f.extra.includes(statusOf(s)))
      && (!f.min || (s.score ?? -1) >= f.min)
      && (!f.beat || beat(s)));
    // Unscored sessions sort last under Score, as on Results.
    const by: Record<Sort, (s: PaperSession) => number> = {
      score: (s) => (s.score == null ? Infinity : -s.score),
      ret: (s) => -returnPct(s),
      edge: (s) => -(returnPct(s) - holdPct(s)),
      new: (s) => -s.startedTs,
    };
    return xs.sort((a, b) => by[f.sort](a) - by[f.sort](b) || b.id - a.id);
  }, [sessions, f]); // eslint-disable-line react-hooks/exhaustive-deps

  const live = shown.filter((s) => s.status !== 'stopped');
  const stopped = shown.filter((s) => s.status === 'stopped');
  return (
    <div className="rv">
      <div className="head">
        <div className="title">
          <h1>Paper trading</h1>
          <p>{active.length} running{attention ? ` · ${attention} need${attention === 1 ? 's' : ''} a look` : ''} · $1,000 of paper money each</p>
        </div>
        <div className="head-right">
          {!!sessions.length && (
            <span className="rv-count">
              <span>{shown.length} of {sessions.length} session{sessions.length === 1 ? '' : 's'}</span>
              <span className="rv-legend"><i className="s" />Session <i className="h" />Holding</span>
            </span>
          )}
        </div>
      </div>
      <div className="rv-body">
        {error && !sessions.length ? <div className="rv-state">{error}</div>
          : loading && !sessions.length ? <div className="rv-state">Loading sessions…</div> : !sessions.length ? (
          <div className="rv-state">
            <p>No paper sessions yet. Open any finished test in Results and choose <b>Start paper trading</b>.</p>
          </div>
        ) : (
          <div className="rv-layout">
            <FilterPanel f={f} setF={setF} markets={markets} tfs={tfs}
                         beatLabel="Beat holding" searchLabel="Search strategy or market"
                         extra={{ title: 'Status', options: STATUS }} />
            <section className="rv-grid">
              {live.map((s) => <Card key={s.id} s={s} now={now} onOpen={onOpen} />)}
              {!!stopped.length && <h2 className="pv-h2">Stopped</h2>}
              {stopped.map((s) => <Card key={s.id} s={s} now={now} onOpen={onOpen} />)}
              {!shown.length && <div className="rv-state">No sessions match these filters.</div>}
            </section>
          </div>
        )}
      </div>
    </div>
  );
}

function Card({ s, now, onOpen }: { s: PaperSession; now: number; onOpen: (id: number) => void }) {
  const ret = returnPct(s);
  const st = stateLine(s, now);
  const off = offScript(s);
  return (
    <button type="button" className={`glass rv-card pv-card ${s.status === 'stopped' ? 'dim' : ''}`} onClick={() => onOpen(s.id)}>
      <div className="rv-ctop">
        <div className="rv-cname"><b>{s.title}</b><small>{s.symbol} · {s.timeframe} · since {new Date(s.startedTs * 1000).toLocaleDateString('en-GB', { day: 'numeric', month: 'short' })}</small></div>
        <ScoreRing score={s.score} band={s.band} unscored={s.unscored}
                   title={s.unscored ? 'Unscored: the test ran one setting' : `Test score ${s.score}`} />
      </div>
      <div>
        <div className="rv-pnl">
          <span className={`rv-big ${s.status === 'waiting' ? '' : ret >= 0 ? 'good' : 'bad'}`}>{s.status === 'waiting' ? '$1,000' : pct(ret)}</span>
          <span className="rv-vs">{s.status === 'waiting' ? 'not traded yet' : `${dollars(equityOf(s))} · vs ${pct(holdPct(s))} holding`}</span>
        </div>
        <Spark s={s} />
      </div>
      <div className="pv-pos">
        <span>{positionText(s)}</span>
        <span>{tradeCount(s)} trade{tradeCount(s) === 1 ? '' : 's'}</span>
      </div>
      <div className={`pv-state ${st.tone}`}><i className={`pv-dot ${s.status}`} />{st.text}</div>
      <div className="rv-tags">
        <span className="rv-tag">{s.mode === 'sim_quote' ? 'Sim · quotes' : 'Sim · bars'}</span>
        {s.unscored && <span className="rv-tag">Unscored</span>}
        {off && <span className="rv-tag warn" title="Below the test's expected range for the last 20 bars. Nothing stops; it's a flag.">Off script</span>}
      </div>
    </button>
  );
}

function Spark({ s }: { s: PaperSession }) {
  const { equity, bh } = s.curve;
  if (equity.length < 2) return <div className="rv-spark pv-spark-empty"><span /></div>;
  const all = [...equity, ...bh];
  const lo = Math.min(...all), hi = Math.max(...all);
  const y = (v: number) => (hi > lo ? 38 - ((v - lo) / (hi - lo)) * 36 : 20);
  const d = (xs: number[]) => xs.map((v, i) => `${i ? 'L' : 'M'}${((i / (xs.length - 1)) * 100).toFixed(1)} ${y(v).toFixed(1)}`).join(' ');
  return (
    <svg className="rv-spark" viewBox="0 0 100 40" preserveAspectRatio="none" aria-hidden="true">
      <path className="h" d={d(bh)} />
      <path className={equity[equity.length - 1] >= s.capital ? 's up' : 's down'} d={d(equity)} />
    </svg>
  );
}

/* -- a session's page ------------------------------------------------------- */

function Session({ s, now, onBack, onOpenTest }: { s: PaperSession; now: number; onBack: () => void; onOpenTest: (id: number) => void }) {
  const [confirm, setConfirm] = useState(false);
  const st = stateLine(s, now);
  const ret = returnPct(s);
  const off = offScript(s);
  const fees = s.fills.reduce((a, f) => a + f.fee, 0);
  const slipCost = s.fills.reduce((a, f) => a + Math.abs(f.price - f.ref) * f.qty, 0);
  const settings = Object.entries(s.params).map(([k, v]) => `${(s.labels[k] ?? k).replace(/ \(.*\)/, '')} ${v}`).join(' · ');
  const live = s.status !== 'stopped';
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  useEffect(() => { setConfirm(false); setErr(null); }, [s.status]);
  const run = async (a: Action, then?: () => void) => {
    setBusy(true); setErr(null);
    const e = await act(s.id, a);
    setBusy(false);
    if (e) setErr(e); else then?.();
  };

  return (
    <div className="sv"><div className="sv-phase on"><div className="sv-results">
      <div className="sv-rtop">
        <button type="button" className="sv-back" onClick={onBack}>
          <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6"><path d="M10 3L5 8l5 5" /></svg>
          All sessions
        </button>
        <div className="sv-crumb"><b>{s.title}</b> · {s.symbol} · {s.timeframe} · started {when(s.startedTs, s.timeframe)}</div>
        {s.unscored ? <span className="sv-chip none" title="The test ran one setting, so there is no score">Unscored</span>
          : <ScoreRing score={s.score} band={s.band} size="sm" title={`Test score ${s.score}`} />}
        <div className={`pv-ctrls ${busy ? 'busy' : ''}`}>
          {live && s.status !== 'stopping' && (s.status === 'paused' || s.status === 'held'
            ? <button type="button" className="glass-btn" disabled={busy} onClick={() => run('resume')}>Resume</button>
            : s.status !== 'halted' && <button type="button" className="glass-btn" disabled={busy} onClick={() => run('pause')}>Pause</button>)}
          {live && s.status !== 'stopping' && (confirm
            ? <>
                <button type="button" className="glass-btn pv-danger" disabled={busy} onClick={() => run('stop')}>
                  {s.qty ? 'Sell everything and stop' : 'Stop for good'}</button>
                <button type="button" className="sv-link" onClick={() => setConfirm(false)}>Cancel</button>
              </>
            : <button type="button" className="glass-btn" disabled={busy} onClick={() => setConfirm(true)}>Stop{s.qty ? ' & flatten' : ''}</button>)}
          {!live && <button type="button" className="glass-btn" disabled={busy} onClick={() => run('remove', onBack)}>Remove</button>}
        </div>
      </div>

      <div className="sv-hero">
        <div>
          <div className="sv-hlabel">Balance · started with {dollars(s.capital)} of paper money</div>
          <div className={`sv-big ${s.status === 'waiting' ? '' : ret >= 0 ? 'good' : 'bad'}`}>{dollars(equityOf(s))}</div>
          <div className="sv-vs">{s.status === 'waiting' ? 'Not traded yet'
            : <><span className="mono">{pct(ret)}</span> since the start · holding {s.base} made <span className="mono">{pct(holdPct(s))}</span></>}</div>
          <p className={`sv-say pv-say ${st.tone}`}><i className={`pv-dot ${s.status}`} />{st.text}</p>
        </div>
        <div className="sv-stats">
          <Stat label="Position" value={positionText(s)} small />
          <Stat label="Cash" value={dollars(s.cash)} />
          <Stat label="Trades" value={String(tradeCount(s))} />
          <Stat label="Max drawdown" value={s.curve.ts.length < 2 ? '—' : maxDdPct(s) < 0.05 ? '0%' : `−${maxDdPct(s).toFixed(1)}%`} tone="bad" />
          <Stat label="Drawdown limit" value={`−${s.ddLimitPct}%`} />
        </div>
      </div>
      {err && <div className="sv-warnline bad">{err}</div>}
      {off && <div className="sv-warnline">Off script: below the range the test expected for the last 20 bars. Nothing stops; it’s a flag for you.</div>}
      {s.status === 'held' && <div className="sv-warnline">Holding: no new entries until you resume or stop. The open position is kept.</div>}
      {s.status === 'paused' && s.reason !== 'by you' && <div className="sv-warnline">Paused by a guard: no new orders, position kept.
        {s.reason?.includes('stale') ? ' It resumes on its own once fresh bars arrive.' : ' Resume to try the script again on the next bar.'}</div>}
      {s.status === 'halted' && <div className="sv-warnline bad">Halted: the ledger failed a check. It needs reconciling before it can trade again.</div>}

      <section className="sv-section pv-chart">
        <PaperChart s={s} />
      </section>

      <section className="sv-section">
        <div className="sv-sech"><h3>Trades</h3><p>{s.fills.length ? `${s.fills.length} fill${s.fills.length === 1 ? '' : 's'} · newest first` : 'None yet. The first one comes when the script signals on a closed bar.'}</p></div>
        {!!s.fills.length && (
          <div className="sv-tblwrap">
            <table className="sv-t">
              <thead><tr><th>Filled</th><th>Side</th><th>Why</th><th>Quantity</th><th>Reference</th><th>Fill price</th><th>Fee</th><th>Signal bar</th></tr></thead>
              <tbody>
                {[...s.fills].reverse().map((f, i) => (
                  <tr key={i}>
                    <td className="mono">{when(f.ts, s.timeframe)}</td>
                    <td><span className={`sv-side ${f.side === 'buy' ? 'long' : 'short'}`}>{f.side}</span></td>
                    <td className="dim">{f.why}</td>
                    <td className="mono">{f.qty.toPrecision(3)} {s.base}</td>
                    <td className="mono">{price(f.ref)}</td>
                    <td className="mono">{price(f.price)}</td>
                    <td className="mono">${f.fee.toFixed(2)}</td>
                    <td className="mono dim">{when(f.signalTs, s.timeframe)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      <div className="pv-two">
        <section className="sv-section">
          <div className="sv-sech"><h3>What happened</h3><p>Newest first</p></div>
          <ol className="pv-events">
            {[...s.events].reverse().map((e, i) => (
              <li key={i} className={e.kind}><span className="mono">{e.kind === 'pause' || e.kind === 'resume' || e.kind === 'stop' ? stamp(e.ts) : when(e.ts, s.timeframe)}</span><EventIcon kind={e.kind} /><p>{e.message}</p></li>
            ))}
          </ol>
        </section>
        <section className="sv-section">
          <div className="sv-sech"><h3>Frozen from the test</h3></div>
          <dl className="pv-frozen">
            <dt>Test</dt><dd><button type="button" className="sv-link" onClick={() => onOpenTest(s.testId)}>#{s.testId} · open it</button></dd>
            <dt>Settings</dt><dd>{settings || 'the script’s defaults'}</dd>
            <dt>Market</dt><dd>{s.symbol} · {s.timeframe} bars from {s.feed}{s.delaySec ? `, ${s.delaySec} s after each close` : ''}</dd>
            <dt>Costs</dt><dd>{s.costText}</dd>
            <dt>Limit</dt><dd>no new entries past a {s.ddLimitPct}% drawdown{s.backtestDdPct ? ` (1.5× the test’s worst, ${s.backtestDdPct}%)` : ''}</dd>
          </dl>
        </section>
      </div>

      <div className="sv-costnote">
        {fillNote(s)} So far that is <b>${(fees + slipCost).toFixed(2)}</b> in costs ({`$${fees.toFixed(2)}`} fees, {`$${slipCost.toFixed(2)}`} slippage).
        Paper money: no order reaches an exchange, and simulated fills are not a promise of real ones.
      </div>
    </div></div></div>
  );
}

function Stat({ label, value, tone, small }: { label: string; value: string; tone?: 'bad'; small?: boolean }) {
  return <div className="sv-stat"><small>{label}</small><b className={`${tone ?? ''} ${small ? 'pv-small' : ''}`}>{value}</b></div>;
}

const ICONS: Partial<Record<PaperEvent['kind'], string>> = {
  start: 'M5 12h14M13 6l6 6-6 6', fill: 'M4 12h16M12 4v16', pause: 'M9 5v14M15 5v14', resume: 'M7 5l12 7-12 7z',
  stale: 'M12 7v5l3 2M12 21a9 9 0 110-18 9 9 0 010 18z', error: 'M12 8v5M12 16v.5M12 21a9 9 0 110-18 9 9 0 010 18z',
  hold: 'M6 12h12', flag: 'M5 21V4h11l-2 4 2 4H5', stop: 'M6 6h12v12H6z',
};

function EventIcon({ kind }: { kind: PaperEvent['kind'] }) {
  const d = useMemo(() => ICONS[kind] ?? 'M12 12h.01', [kind]);
  return (
    <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d={d} />
    </svg>
  );
}
