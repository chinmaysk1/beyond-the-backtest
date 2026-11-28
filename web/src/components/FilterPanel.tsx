'use client';

/* The filters panel on the left of Results and Paper trading: search, sort,
 * a minimum score, a "beat holding" switch, and chips for market and
 * timeframe (plus any extra chip groups a page adds, such as status). One
 * component, so the two pages filter the same way. */

export type Sort = 'score' | 'ret' | 'edge' | 'new';
export const SORTS: [Sort, string][] = [['score', 'Score'], ['ret', 'Return'], ['edge', 'vs holding'], ['new', 'Newest']];

export type Filters = { q: string; sort: Sort; min: number; beat: boolean; markets: string[]; tfs: string[]; extra: string[] };
export const NO_FILTERS: Filters = { q: '', sort: 'score', min: 0, beat: false, markets: [], tfs: [], extra: [] };

export default function FilterPanel({ f, setF, markets, tfs, beatLabel, extra, searchLabel }: {
  f: Filters; setF: (fn: (x: Filters) => Filters) => void;
  markets: string[]; tfs: string[]; beatLabel: string; searchLabel: string;
  extra?: { title: string; options: [string, string][] };     // [value, label]
}) {
  const toggle = (k: 'markets' | 'tfs' | 'extra', v: string) =>
    setF((x) => ({ ...x, [k]: x[k].includes(v) ? x[k].filter((y) => y !== v) : [...x[k], v] }));
  return (
    <aside className="glass rv-filters">
      <div className="rv-ftop"><b>Filters</b>
        <button type="button" className="rv-clear" onClick={() => setF((x) => ({ ...NO_FILTERS, sort: x.sort }))}>Clear</button></div>
      <label className="rv-search">
        <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
          <circle cx="11" cy="11" r="7" /><path d="M20 20l-3.5-3.5" /></svg>
        <input value={f.q} placeholder="Search" aria-label={searchLabel}
               onChange={(e) => setF((x) => ({ ...x, q: e.target.value }))} />
      </label>
      <div>
        <div className="rv-fh">Sort by</div>
        <div className="rv-sort">
          {SORTS.map(([k, label]) => (
            <button key={k} type="button" className={f.sort === k ? 'on' : ''}
                    onClick={() => setF((x) => ({ ...x, sort: k }))}>{label}</button>
          ))}
        </div>
      </div>
      <div>
        <div className="rv-fh">Score at least</div>
        <div className="rv-range">
          <input type="range" min={0} max={100} value={f.min} aria-label="Minimum score"
                 onChange={(e) => setF((x) => ({ ...x, min: +e.target.value }))} />
          <span className="mono">{f.min}</span>
        </div>
      </div>
      <label className="rv-toggle">
        <span>{beatLabel}</span>
        <input type="checkbox" checked={f.beat} onChange={(e) => setF((x) => ({ ...x, beat: e.target.checked }))} />
        <i aria-hidden="true" />
      </label>
      {extra && (
        <div>
          <div className="rv-fh">{extra.title}</div>
          <div className="rv-chips">
            {extra.options.map(([v, label]) => (
              <button key={v} type="button" className={f.extra.includes(v) ? 'on' : ''} onClick={() => toggle('extra', v)}>{label}</button>
            ))}
          </div>
        </div>
      )}
      <div>
        <div className="rv-fh">Market</div>
        <div className="rv-chips">
          {markets.map((m) => (
            <button key={m} type="button" className={f.markets.includes(m) ? 'on' : ''} onClick={() => toggle('markets', m)}>{m}</button>
          ))}
        </div>
      </div>
      <div>
        <div className="rv-fh">Timeframe</div>
        <div className="rv-chips">
          {tfs.map((x) => (
            <button key={x} type="button" className={f.tfs.includes(x) ? 'on' : ''} onClick={() => toggle('tfs', x)}>{x}</button>
          ))}
        </div>
      </div>
    </aside>
  );
}
