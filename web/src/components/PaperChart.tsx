'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import type { Bar } from '../lib/adjust';
import { price as fmtPrice } from '../lib/format';
import { TF_SEC, when, type PaperSession } from '../lib/paper';
import type { AdjustMode } from '../lib/types';

import CandleChart, { type Marker, type Secondary, type VLine } from './CandleChart';

/* A paper session on the Data page's own chart: the same canvas, colours and
 * controls (timeframe, linear / log, raw / split / total; wheel to zoom, drag
 * to pan, drag an axis to stretch it, double-click to reset), with the
 * session drawn on top:
 *
 *   markers     a green arrow under the bar for every buy, red over it for
 *               every sell, and a tick at the fill price
 *   lines       the session's balance and $1,000 held, over the candles on
 *               their own dollar scale: a second axis right of the price axis,
 *               the dashed line at the $1,000 start. The readout above gives
 *               both at the cursor.
 *   lines       where it started, and where it stopped or paused
 *
 * A session that has just started has no balance yet: candles and "Started". */

const PAGE = 1500;
const CRYPTO_TFS = ['5m', '15m', '30m', '1h', '4h', '1d'];
const EQUITY_TFS = ['5m', '15m', '30m', '1h', '1d'];
const ADJUSTMENTS: { id: AdjustMode; label: string }[] = [
  { id: 'none', label: 'Raw' }, { id: 'split', label: 'Split-adjusted' }, { id: 'total', label: 'Total return' },
];
const SESSION = '#7fb89d';
const HOLD = '#6f9bd6';

export default function PaperChart({ s }: { s: PaperSession }) {
  const [tf, setTf] = useState(s.timeframe);
  const [scale, setScale] = useState<'linear' | 'log'>('linear');
  const [adjust, setAdjust] = useState<AdjustMode>('split');
  const [bars, setBars] = useState<Bar[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [hovered, setHovered] = useState<Bar | null>(null);
  const busy = useRef(false);
  const exhausted = useRef(false);
  const tfs = s.crypto ? CRYPTO_TFS : EQUITY_TFS;

  useEffect(() => { setTf(s.timeframe); }, [s.id, s.timeframe]);

  useEffect(() => {
    let live = true;
    setBars(null); setError(null); setHovered(null);
    exhausted.current = false;
    const q = new URLSearchParams({ symbol: s.symbol, timeframe: tf, adjust, limit: String(PAGE) });
    fetch(`/api/bars?${q}`).then(async (res) => {
      const body = await res.json();
      if (!live) return;
      if (!res.ok) { setError(body.error ?? 'Could not load bars'); return; }
      setBars(body.bars ?? []);
    }).catch(() => { if (live) setError('Could not load bars'); });
    return () => { live = false; };
  }, [s.symbol, tf, adjust]);

  // Older history as the view nears the oldest bar held, as on the Data page.
  const loadMore = useCallback(async () => {
    if (!bars?.length || busy.current || exhausted.current) return;
    busy.current = true;
    try {
      const q = new URLSearchParams({ symbol: s.symbol, timeframe: tf, adjust, limit: String(PAGE), before: String(bars[0].ts) });
      const res = await fetch(`/api/bars?${q}`);
      if (!res.ok) return;
      const older: Bar[] = (await res.json()).bars ?? [];
      if (!older.length) { exhausted.current = true; return; }
      setBars((cur) => (cur && cur.length && older[older.length - 1].ts < cur[0].ts ? [...older, ...cur] : cur));
    } catch { /* no more this time */ } finally { busy.current = false; }
  }, [bars, s.symbol, tf, adjust]);

  const overlay = s.startPx != null && s.curve.ts.length > 0;
  const secondary = useMemo<Secondary | undefined>(() => (overlay ? {
    title: 'Balance',
    baseline: s.capital,
    fmt: dollars,
    lines: [
      { color: HOLD, width: 1.4, points: s.curve.ts.map((t, k) => ({ ts: t, value: s.curve.bh[k] })) },
      { color: SESSION, width: 2, points: s.curve.ts.map((t, k) => ({ ts: t, value: s.curve.equity[k] })) },
    ],
  } : undefined), [overlay, s.curve, s.capital]);

  const markers = useMemo<Marker[]>(() => s.fills.map((f) => ({ ts: f.ts, side: f.side, price: f.price })), [s.fills]);

  const vlines = useMemo<VLine[]>(() => {
    const out: VLine[] = [{ ts: s.startedTs, label: 'Started', color: '#9aa1a9' }];
    const last = s.curve.ts[s.curve.ts.length - 1];
    if (last != null && (s.status === 'stopped' || (s.status === 'paused' && s.reason !== 'by you'))) {
      out.push({ ts: last + (TF_SEC[s.timeframe] ?? 0), label: s.status === 'stopped' ? 'Stopped' : 'Paused', color: '#b38b4d' });
    }
    return out;
  }, [s.startedTs, s.curve.ts, s.status, s.reason, s.timeframe]);

  // The session's values at the hovered bar: its last processed bar at or before it.
  const at = useMemo(() => {
    if (!hovered || !overlay) return null;
    const end = hovered.ts + (TF_SEC[tf] ?? 0);
    let k = -1;
    for (let i = 0; i < s.curve.ts.length && s.curve.ts[i] < end; i++) k = i;
    return k < 0 ? null : { eq: s.curve.equity[k], bh: s.curve.bh[k] };
  }, [hovered, overlay, s.curve, tf]);

  const shown = hovered ?? bars?.[bars.length - 1] ?? null;

  return (
    <div className="pc">
      <div className="pc-bar">
        <div className="seg" role="group" aria-label="Timeframe">
          {tfs.map((t) => (
            <button key={t} type="button" className={t === tf ? 'on' : ''} onClick={() => setTf(t)}
                    title={t === s.timeframe ? 'The timeframe this session trades' : undefined}>
              {t}{t === s.timeframe && <i className="pc-own" />}
            </button>
          ))}
        </div>
        <div className="pc-bar-right">
          <div className="seg" role="group" aria-label="Price scale">
            {(['linear', 'log'] as const).map((x) => (
              <button key={x} type="button" className={scale === x ? 'on' : ''} onClick={() => setScale(x)}>{x === 'log' ? 'Log' : 'Linear'}</button>
            ))}
          </div>
          <div className="seg" role="group" aria-label="Adjustment">
            {ADJUSTMENTS.map((a) => (
              <button key={a.id} type="button" className={a.id === adjust ? 'on' : ''} onClick={() => setAdjust(a.id)}>{a.label}</button>
            ))}
          </div>
        </div>
      </div>

      <div className="pc-read mono">
        {shown && <>
          <span>{when(shown.ts, tf)}</span>
          <Ohlc bar={shown} />
          {overlay && at && <>
            <span className="pc-k"><i style={{ background: SESSION }} />session<b>{dollars(at.eq)}</b></span>
            <span className="pc-k"><i style={{ background: HOLD }} />holding<b>{dollars(at.bh)}</b></span>
          </>}
        </>}
        <span className="pc-legend">
          {s.fills.length > 0 && <><b className="pc-tri buy">▲</b>buy <b className="pc-tri sell">▼</b>sell</>}
          {overlay && !at && <><span className="pc-k"><i style={{ background: SESSION }} />session</span><span className="pc-k"><i style={{ background: HOLD }} />holding $1,000</span></>}
        </span>
      </div>

      <div className="pc-canvas">
        {error ? <div className="pc-msg">{error}</div>
          : !bars ? <div className="pc-msg">Loading prices…</div>
            : (
              <CandleChart
                bars={bars}
                seriesKey={`paper|${s.id}|${s.symbol}|${tf}|${adjust}`}
                scale={scale}
                onHover={setHovered}
                onNeedMore={loadMore}
                secondary={secondary}
                markers={markers}
                vlines={vlines}
                fitFrom={s.startedTs}
              />
            )}
      </div>
      <p className="pc-note">Wheel to zoom, drag to pan, drag an axis to stretch it, double-click to reset.{overlay ? ' The session and holding lines read on the dollar axis at the far right; the dashed line is the $1,000 start.' : ''}</p>
    </div>
  );
}

function Ohlc({ bar }: { bar: Bar }) {
  const col = bar.close >= bar.open ? 'var(--good)' : 'var(--bad)';
  return (
    <>
      <span>O<b style={{ color: col }}>{fmtPrice(bar.open)}</b></span>
      <span>H<b style={{ color: col }}>{fmtPrice(bar.high)}</b></span>
      <span>L<b style={{ color: col }}>{fmtPrice(bar.low)}</b></span>
      <span>C<b style={{ color: col }}>{fmtPrice(bar.close)}</b></span>
      {bar.partial && <span style={{ color: 'var(--warn)' }}>forming</span>}
    </>
  );
}

export function dollars(v: number): string {
  return `${v < 0 ? '−' : ''}$${Math.abs(v).toLocaleString('en-US', { maximumFractionDigits: 0 })}`;
}
