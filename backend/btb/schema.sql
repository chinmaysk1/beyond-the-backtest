-- Beyond the Backtest -- database schema.
--
-- Two principles decide almost everything below.
--
-- 1. `bars` holds RAW PRINTS. No adjustment is ever applied on the way in.
--    Storing split-adjusted prices looks immutable but is not: when a symbol
--    splits, every adjusted price before it silently changes meaning, without
--    a single row being written. Storing what actually traded, and computing
--    the adjustment at read time from `events`, makes each row a permanent
--    fact. That is what lets this database be the single source of truth with
--    no snapshot tier beside it.
--
-- 2. Exactly one row per series is ever rewritten: the forming bar. Everything
--    else is insert-only. See the note above `bars` for how that is bounded.

-- ---------------------------------------------------------------------------
-- Market data
-- ---------------------------------------------------------------------------

-- Raw OHLCV. ts is UTC epoch SECONDS and is the bar's OPEN time.
--
-- The primary key is the merge rule. `INSERT ... ON CONFLICT DO UPDATE` means
-- a re-read of a bar replaces the earlier read of that same bar, atomically and
-- without a lock held in application code. In practice that only ever fires on
-- the newest bar, because older bars are never re-fetched with different
-- values -- but if a venue does correct a bad print, the correction lands
-- rather than being silently dropped.
CREATE TABLE IF NOT EXISTS bars (
    source     text   NOT NULL,
    symbol     text   NOT NULL,
    timeframe  text   NOT NULL,
    ts         bigint NOT NULL,
    open       double precision NOT NULL,
    high       double precision NOT NULL,
    low        double precision NOT NULL,
    close      double precision NOT NULL,
    volume     double precision NOT NULL,
    -- TRUE while this bar's period has not yet elapsed. Research reads exclude
    -- these; a partial bar's "close" is just the current price, and letting one
    -- into a backtest hands the strategy a look at an unfinished future.
    partial    boolean NOT NULL DEFAULT false,
    PRIMARY KEY (source, symbol, timeframe, ts)
);

-- The read path is almost always "one series, ordered, within a window".
CREATE INDEX IF NOT EXISTS bars_series_ts
    ON bars (symbol, timeframe, source, ts);

-- Corporate actions, kept out of `bars` so that table stays append-only.
--
-- Amounts and ratios are stored exactly as the venue reports them. Whether a
-- dividend is itself split-adjusted is a property of the source and is recorded
-- in `series.meta`, not guessed at here.
CREATE TABLE IF NOT EXISTS events (
    source  text   NOT NULL,
    symbol  text   NOT NULL,
    ts      bigint NOT NULL,          -- ex-date, at the session open, UTC
    kind    text   NOT NULL CHECK (kind IN ('split', 'dividend')),
    ratio   double precision,         -- split: 7 for a 7:1
    amount  double precision,         -- dividend: per share, quote currency
    label   text,
    PRIMARY KEY (source, symbol, ts, kind)
);

-- The manifest, as a table. What used to be a JSON sidecar per Parquet file.
-- "Which series are stale?" is now one query instead of a directory walk.
CREATE TABLE IF NOT EXISTS series (
    source         text NOT NULL,
    symbol         text NOT NULL,
    timeframe      text NOT NULL,
    asset_class    text,                    -- 'crypto' | 'equity'
    first_ts       bigint,
    last_ts        bigint,                  -- newest COMPLETE bar
    row_count      integer NOT NULL DEFAULT 0,
    fetched_at     timestamptz,             -- last time new bars arrived
    checked_at     timestamptz,             -- last time we asked, new or not
    venue_timezone text,
    -- Whether the venue's own OHLC arrives adjusted. Yahoo ships split-adjusted
    -- prices, so storing raw prints means UN-adjusting on the way in; this
    -- records that it was done, because getting it wrong is invisible.
    feed_adjustment text,
    integrity      jsonb,                   -- the audit report as of last write
    meta           jsonb,
    PRIMARY KEY (source, symbol, timeframe)
);

-- The curated universe. A public app must not let anyone fetch anything.
CREATE TABLE IF NOT EXISTS universe (
    symbol      text PRIMARY KEY,
    source      text NOT NULL,
    asset_class text NOT NULL,
    sector      text,
    name        text,
    timeframes  text[] NOT NULL,
    since       bigint,                     -- pinned start, for reproducibility
    active      boolean NOT NULL DEFAULT true
);

-- ---------------------------------------------------------------------------
-- Application
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS users (
    id         uuid PRIMARY KEY,
    email      text UNIQUE,
    created_at timestamptz NOT NULL DEFAULT now()
);

-- Login is by username and password, held here rather than delegated to an
-- OAuth provider.
--
-- `password_hash` stores an argon2id digest -- NOT an encoding, and not a fast
-- hash. base64 is reversible, so anyone who reads this table reads every
-- password (including whatever the user reuses elsewhere); SHA-256 is
-- irreversible but a GPU tries billions of guesses a second against it. argon2id
-- is deliberately slow and memory-hard, and its parameters live inside each
-- digest, so they can be raised later without invalidating existing rows.
--
-- Added by ALTER rather than folded into the CREATE above, because the table
-- already exists in the deployed database and this file is applied repeatedly.
ALTER TABLE users ADD COLUMN IF NOT EXISTS username      text;
ALTER TABLE users ADD COLUMN IF NOT EXISTS password_hash text;
ALTER TABLE users ALTER COLUMN email DROP NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS users_username_key ON users (username);

-- A strategy is a validated JSON spec, never code. spec_sha makes a result
-- traceable to the exact spec that produced it even after the user edits it.
CREATE TABLE IF NOT EXISTS strategies (
    id         uuid PRIMARY KEY,
    user_id    uuid REFERENCES users(id),
    name       text NOT NULL,
    spec       jsonb NOT NULL,
    spec_sha   text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now()
);

-- The seam between the web app and the Python worker. The app inserts and
-- returns; the worker claims with SELECT ... FOR UPDATE SKIP LOCKED. No
-- synchronous call ever crosses the runtime boundary.
CREATE TABLE IF NOT EXISTS jobs (
    id          bigserial PRIMARY KEY,
    user_id     uuid REFERENCES users(id),
    kind        text NOT NULL,              -- 'backtest' | 'sweep' | 'refresh' | 'backfill'
    payload     jsonb NOT NULL,
    status      text NOT NULL DEFAULT 'queued'
                CHECK (status IN ('queued','running','done','failed','cancelled')),
    priority    integer NOT NULL DEFAULT 100,
    claimed_by  text,
    claimed_at  timestamptz,
    finished_at timestamptz,
    error       text,
    created_at  timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS jobs_queue
    ON jobs (status, priority, id) WHERE status = 'queued';

-- One row per parameter combination evaluated.
--
-- `as_of` is what makes a result reproducible. Immutable rows are not enough on
-- their own: the same query next year returns more bars because more bars
-- exist. Re-running with the recorded as_of reproduces the number exactly.
CREATE TABLE IF NOT EXISTS runs (
    id           bigserial PRIMARY KEY,
    job_id       bigint REFERENCES jobs(id),
    strategy_id  uuid REFERENCES strategies(id),
    symbol       text NOT NULL,
    timeframe    text NOT NULL,
    params       jsonb NOT NULL,
    window_start bigint NOT NULL,
    window_end   bigint NOT NULL,
    as_of        bigint NOT NULL,
    split        text,                      -- 'train' | 'test' | 'holdout'
    metrics      jsonb NOT NULL,
    created_at   timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS runs_lookup
    ON runs (strategy_id, symbol, timeframe, split);

-- Resuming a sweep depends on recognising work already done. Without this, an
-- interrupted sweep silently re-runs everything it already has.
-- ---------------------------------------------------------------------------
-- Engine (Weeks 2–3). Additive, applied with ALTER so this file stays re-runnable.
-- ---------------------------------------------------------------------------

-- What a job produced, and how far along it is. The web app polls these; a
-- sweep reports progress as the fraction of combinations done.
ALTER TABLE jobs ADD COLUMN IF NOT EXISTS result   jsonb;
ALTER TABLE jobs ADD COLUMN IF NOT EXISTS progress real;
CREATE INDEX IF NOT EXISTS jobs_user_status ON jobs (user_id, status);

-- Everything besides params and window that changes a result: costs, fill
-- model, sizing, adjustment mode. A run is not reproducible without it.
ALTER TABLE runs ADD COLUMN IF NOT EXISTS config jsonb NOT NULL DEFAULT '{}'::jsonb;
-- Trade list and downsampled equity curve, for runs the UI draws. NULL for
-- sweep rows, which only need their metrics.
ALTER TABLE runs ADD COLUMN IF NOT EXISTS trades jsonb;
ALTER TABLE runs ADD COLUMN IF NOT EXISTS equity jsonb;

-- ---------------------------------------------------------------------------
-- Pine strategies (Weeks 7–8). Additive, like the block above.
-- ---------------------------------------------------------------------------

-- A strategy is Pine source now. `spec` stays NOT NULL: for a Pine row it holds
-- the description the pages read (title, style, labels, grid), never code, and
-- legacy JSON rows keep their spec. `source_sha` is over the normalised source
-- (line endings, trailing space), so one script pasted twice is one row.
ALTER TABLE strategies ADD COLUMN IF NOT EXISTS language   text NOT NULL DEFAULT 'json';
ALTER TABLE strategies ADD COLUMN IF NOT EXISTS source     text;
ALTER TABLE strategies ADD COLUMN IF NOT EXISTS source_sha text;
CREATE INDEX IF NOT EXISTS strategies_source_sha ON strategies (user_id, source_sha);

-- What the user's own AI uses to act on their account (the MCP server).
-- Tokens and codes are stored as sha256, never as issued: a leaked table
-- grants nothing. OAuth clients register themselves (RFC 7591), which is how
-- Claude.ai and ChatGPT connectors attach without a manual step.
CREATE TABLE IF NOT EXISTS oauth_clients (
    client_id     text PRIMARY KEY,
    name          text,
    redirect_uris text[] NOT NULL,
    created_at    timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS oauth_codes (
    code_hash      text PRIMARY KEY,
    client_id      text NOT NULL REFERENCES oauth_clients(client_id) ON DELETE CASCADE,
    user_id        uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    redirect_uri   text NOT NULL,
    code_challenge text NOT NULL,             -- PKCE S256, required
    scope          text NOT NULL,
    expires_at     timestamptz NOT NULL,
    used_at        timestamptz
);

-- One table for every bearer token: OAuth access and refresh tokens, and the
-- personal access tokens a user creates for Claude Code.
CREATE TABLE IF NOT EXISTS api_tokens (
    id           uuid PRIMARY KEY,
    user_id      uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    token_hash   text NOT NULL UNIQUE,
    kind         text NOT NULL CHECK (kind IN ('access', 'refresh', 'personal')),
    client_id    text REFERENCES oauth_clients(client_id) ON DELETE CASCADE,
    name         text,
    scope        text NOT NULL,
    created_at   timestamptz NOT NULL DEFAULT now(),
    last_used_at timestamptz,
    expires_at   timestamptz,
    revoked_at   timestamptz
);
CREATE INDEX IF NOT EXISTS api_tokens_user ON api_tokens (user_id, kind);

-- Resuming a sweep depends on recognising work already done. Without this, an
-- interrupted sweep silently re-runs everything it already has.
--
-- The key includes `config`. The Week 1 index did not, which would have made
-- a re-run at a different commission return the old result as if it were the
-- new one. Nothing had been written to `runs` before this, so replacing the
-- index loses nothing.
DROP INDEX IF EXISTS runs_dedupe;
CREATE UNIQUE INDEX IF NOT EXISTS runs_dedupe_v2
    ON runs (strategy_id, symbol, timeframe, split, window_start, window_end,
             md5(params::text), md5(config::text));

CREATE INDEX IF NOT EXISTS runs_job ON runs (job_id);
CREATE INDEX IF NOT EXISTS strategies_name ON strategies (name, created_at DESC);

-- ---------------------------------------------------------------------------
-- Paper trading (Weeks 9–10). Additive, like the blocks above.
-- ---------------------------------------------------------------------------
--
-- A session is one successful backtest, frozen -- its strategy row (rows are
-- never edited: an edit is a new row), settings, market, adjustment and costs
-- -- trading incoming closed bars with its own paper money. The web app
-- inserts sessions and flips pause/resume/stop; only the trader process
-- (btb.paper) writes orders, fills and equity. See deploy/paper-roles.sql.
CREATE TABLE IF NOT EXISTS paper_sessions (
    id              bigserial PRIMARY KEY,
    user_id         uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    source_job_id   bigint NOT NULL REFERENCES jobs(id),     -- the successful backtest
    strategy_id     uuid NOT NULL REFERENCES strategies(id), -- the exact script version
    title           text NOT NULL,
    symbol          text NOT NULL,
    timeframe       text NOT NULL,
    asset_class     text NOT NULL,
    adjust          text NOT NULL DEFAULT 'none',
    params          jsonb NOT NULL,
    costs           jsonb NOT NULL DEFAULT '{}'::jsonb,      -- the backtest payload's costs, if any
    config          jsonb NOT NULL DEFAULT '{}'::jsonb,      -- the backtest's recorded config
    score           real,                                     -- NULL: unscored, or no sweep
    band            text,
    unscored        boolean NOT NULL DEFAULT false,
    initial_capital double precision NOT NULL DEFAULT 1000,
    execution_mode  text NOT NULL DEFAULT 'sim_bar' CHECK (execution_mode IN ('sim_bar', 'sim_quote')),
    fill_model      integer NOT NULL DEFAULT 1,
    backtest_dd_pct real,
    dd_limit_pct    real NOT NULL DEFAULT 25,
    status          text NOT NULL DEFAULT 'waiting'
                    CHECK (status IN ('waiting','running','paused','held','halted','stopping','stopped')),
    reason          text,                                     -- why paused / held / halted
    started_ts      bigint NOT NULL,                          -- when it was started (epoch s)
    trade_start_ts  bigint,                                   -- first bar it may trade: opened at/after start
    start_px        double precision,                         -- that bar's open: what holding is measured from
    last_bar_ts     bigint,                                   -- open time of the newest processed bar
    next_due_ts     bigint,                                   -- when its next bar is due to close (trader-kept)
    stopped_ts      bigint,
    cash            double precision NOT NULL,
    position        double precision NOT NULL DEFAULT 0,
    last_target     double precision NOT NULL DEFAULT 0,      -- the script's last intended exposure
    peak_equity     double precision NOT NULL,
    data_delay_s    real,                                     -- bar close -> stored, last measured
    lag_s           real,                                     -- bar close -> processed, last measured
    created_at      timestamptz NOT NULL DEFAULT now(),
    updated_at      timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS paper_sessions_user ON paper_sessions (user_id, status);
CREATE INDEX IF NOT EXISTS paper_sessions_active ON paper_sessions (status)
    WHERE status IN ('waiting','running','paused','held','stopping');

-- An order is the script's intent after a closed bar: its target exposure,
-- filled at the NEXT bar's open (bar mode). Written in the same transaction as
-- the bar that produced it, and keyed by (session, signal bar), so a retry can
-- never add a second one.
CREATE TABLE IF NOT EXISTS paper_orders (
    id              bigserial PRIMARY KEY,
    session_id      bigint NOT NULL REFERENCES paper_sessions(id) ON DELETE CASCADE,
    signal_bar_ts   bigint NOT NULL,
    target          double precision NOT NULL,                -- exposure, -1..1
    reduce_only     boolean NOT NULL DEFAULT false,
    reason          text NOT NULL,
    status          text NOT NULL DEFAULT 'pending'
                    CHECK (status IN ('pending','filled','cancelled')),
    idempotency_key text NOT NULL UNIQUE,
    created_at      timestamptz NOT NULL DEFAULT now(),
    done_at         timestamptz
);
CREATE INDEX IF NOT EXISTS paper_orders_pending ON paper_orders (session_id) WHERE status = 'pending';

-- A fill: one leg of an order (a reversal closes, then opens).
CREATE TABLE IF NOT EXISTS paper_fills (
    id             bigserial PRIMARY KEY,
    order_id       bigint NOT NULL REFERENCES paper_orders(id) ON DELETE CASCADE,
    session_id     bigint NOT NULL REFERENCES paper_sessions(id) ON DELETE CASCADE,
    fill_sequence  integer NOT NULL,
    ts             bigint NOT NULL,                           -- open time of the bar it filled on
    ref            double precision NOT NULL,                 -- the price it filled against
    price          double precision NOT NULL,                 -- after adverse slippage
    qty            double precision NOT NULL,                 -- signed: buys positive
    fee            double precision NOT NULL,
    why            text NOT NULL,
    UNIQUE (order_id, fill_sequence)
);
CREATE INDEX IF NOT EXISTS paper_fills_session ON paper_fills (session_id, ts);

CREATE TABLE IF NOT EXISTS paper_equity (
    session_id  bigint NOT NULL REFERENCES paper_sessions(id) ON DELETE CASCADE,
    bar_ts      bigint NOT NULL,                              -- open time; valued at its close
    cash        double precision NOT NULL,
    position    double precision NOT NULL,
    mark        double precision NOT NULL,
    equity      double precision NOT NULL,
    hold        double precision NOT NULL,                    -- the capital, simply held
    PRIMARY KEY (session_id, bar_ts)
);

CREATE TABLE IF NOT EXISTS paper_events (
    id          bigserial PRIMARY KEY,
    session_id  bigint NOT NULL REFERENCES paper_sessions(id) ON DELETE CASCADE,
    ts          bigint NOT NULL,
    kind        text NOT NULL,
    message     text NOT NULL,
    meta        jsonb
);
CREATE INDEX IF NOT EXISTS paper_events_session ON paper_events (session_id, id);
