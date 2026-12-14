'use client';

import { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';

import { fillNote, type StartRequest } from '../lib/paper';

/* "Start paper trading", from a test's page. Any finished test can start one:
 * no score or verdict is required, and a low or missing score earns a short
 * note, not another confirmation. The sheet shows exactly what gets frozen. */

export default function StartPaperSheet({ req, onStart, onClose }: {
  req: StartRequest; onStart: () => Promise<string | null>; onClose: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') { e.stopPropagation(); onClose(); } };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [onClose]);

  const crypto = req.symbol.includes('/');
  const settings = Object.entries(req.params).map(([k, v]) => `${(req.labels[k] ?? k.replace(/_/g, ' ')).replace(/ \(.*\)/, '')} ${v}`).join(' · ');
  const note = req.unscored
    ? 'Unscored: the test ran one setting, so nothing yet says its edge beats luck. Paper trading is a fine way to find out.'
    : req.score == null ? 'No score: the sweep failed or predates scoring. You can still paper trade it.'
      : req.band === 'low' ? `A score of ${req.score} is low: the backtest edge may be luck. You can still paper trade it.` : null;

  // On <body>: the room's stage is transformed, which would pin a fixed overlay to it.
  return createPortal(
    <div className="pv-sheet-bg" onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div className="glass pv-sheet" role="dialog" aria-modal="true" aria-labelledby="pv-sheet-h">
        <div className="pv-sheet-top">
          <h2 id="pv-sheet-h">Paper trade this</h2>
          <button type="button" className="icon-btn" aria-label="Close" onClick={onClose}>
            <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6"><path d="M3 3l10 10M13 3L3 13" /></svg>
          </button>
        </div>
        <p className="pv-sheet-lead">This runs on incoming prices with <b>$1,000 of paper money</b>.</p>
        <dl className="pv-frozen">
          <dt>Strategy</dt><dd>{req.title}</dd>
          <dt>Market</dt><dd>{req.symbol} · {req.timeframe} bars from {crypto ? 'Bitstamp' : 'Yahoo Finance'}, acting after each bar closes{crypto ? '' : ', in market hours'}</dd>
          <dt>Settings</dt><dd>{settings || 'the script’s defaults'} <span className="pv-dim">· exactly as tested</span></dd>
          <dt>Balance</dt><dd>$1,000, its own: other sessions don’t share it</dd>
          <dt>Fills</dt><dd>{fillNote({ mode: 'sim_bar', costText: req.costText, feed: '' })}</dd>
          <dt>Guards</dt><dd>Pauses if data goes stale or the script errors. Stops new entries past 1.5× the test’s worst drawdown.</dd>
        </dl>
        {note && <p className="pv-sheet-note">{note}</p>}
        {err && <p className="pv-sheet-note bad">{err}</p>}
        <div className="pv-sheet-btns">
          <button type="button" className="sv-link" onClick={onClose}>Cancel</button>
          <button type="button" className="glass-btn pv-go" disabled={busy}
                  onClick={async () => { setBusy(true); setErr(null); const e = await onStart(); setBusy(false); setErr(e); }}>
            {busy ? 'Starting…' : 'Start paper trading'}</button>
        </div>
      </div>
    </div>,
    document.body,
  );
}
