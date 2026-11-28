"""python -m btb.paper trader [--once] [--poll SECONDS] [--no-feed]"""
from __future__ import annotations

import argparse


def main(argv=None) -> None:
    ap = argparse.ArgumentParser(prog="btb.paper")
    sub = ap.add_subparsers(dest="cmd", required=True)
    t = sub.add_parser("trader", help="move paper sessions forward as bars close")
    t.add_argument("--once", action="store_true", help="one pass, then exit")
    t.add_argument("--poll", type=float, default=5.0)
    t.add_argument("--no-feed", action="store_true", help="leave fetching bars to the worker")
    a = ap.parse_args(argv)
    if a.cmd == "trader":
        from .trader import run
        run(poll=a.poll, once=a.once, feed=not a.no_feed)


if __name__ == "__main__":
    main()
