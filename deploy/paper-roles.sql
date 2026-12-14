-- The paper trader's own database role (Weeks 9-10 plan, decision 2).
--
-- It may READ market data and the strategies it trades, and write only the
-- paper_* tables. It cannot touch jobs, runs, users or tokens, so a bug in the
-- trader can corrupt nothing but paper results; and nothing outside the
-- trader writes orders, fills or equity.
--
-- Run as the btb owner, with the password in a psql variable:
--   docker exec -i btb-postgres psql -U btb -d btb -v pw="$TRADER_PW" < deploy/paper-roles.sql
-- Re-runnable.

SELECT 'CREATE ROLE btb_trader LOGIN'
WHERE NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'btb_trader') \gexec
ALTER ROLE btb_trader WITH LOGIN PASSWORD :'pw';

GRANT CONNECT ON DATABASE btb TO btb_trader;
GRANT USAGE ON SCHEMA public TO btb_trader;
GRANT SELECT ON bars, series, universe, events, strategies TO btb_trader;
GRANT SELECT, INSERT, UPDATE ON paper_sessions, paper_orders, paper_fills, paper_equity, paper_events
    TO btb_trader;
GRANT USAGE ON SEQUENCE paper_orders_id_seq, paper_fills_id_seq, paper_events_id_seq TO btb_trader;
