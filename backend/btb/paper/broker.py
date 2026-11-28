"""Deterministic bar fills; saved assumptions are part of every session."""
from __future__ import annotations

import math
from dataclasses import dataclass


@dataclass(frozen=True)
class Fill:
    qty: float                 # signed: buys positive, sells negative
    price: float
    fee: float


class SimBroker:
    def __init__(self, costs: dict, tick: float = 0.01):
        self.costs = costs
        self.tick = tick
        self.kind = costs.get("commission_type") or "percent"
        if self.kind not in ("percent", "cash_per_order", "cash_per_contract"):
            raise ValueError(f"unsupported commission type: {self.kind}")
        self.commission = float(costs.get("commission_value") or costs.get("commission_pct") or 0)
        self.bps = float(costs.get("slippage_bps") or 0)
        self.ticks = float(costs.get("slippage_ticks") or 0)
        if not all(math.isfinite(x) and x >= 0 for x in
                   (self.commission, self.bps, self.ticks, tick)):
            raise ValueError("costs must be finite and non-negative")

    def fill(self, qty: float, reference: float) -> Fill:
        if not math.isfinite(qty) or not math.isfinite(reference) or reference <= 0:
            raise ValueError("invalid fill quantity or reference price")
        if abs(qty) < 1e-12:
            return Fill(0, reference, 0)
        slip = reference * self.bps / 10_000 + self.ticks * self.tick
        price = reference + math.copysign(slip, qty)
        if price <= 0:
            raise ValueError("slippage exceeds price")
        fee = (abs(qty) * price * self.commission / 100 if self.kind == "percent"
               else self.commission if self.kind == "cash_per_order"
               else abs(qty) * self.commission)
        return Fill(qty, price, fee)

    def quantity(self, exposure: float, equity: float, reference: float) -> float:
        """Rebase replay exposure to real Sim equity, capped at one times equity.

        Reserve adverse slippage and fees so a cash-long entry never borrows.
        Fixed-quantity Pine strategies are thus rebased, not copied literally.
        """
        if not all(math.isfinite(x) for x in (exposure, equity, reference)) or reference <= 0:
            raise ValueError("non-finite sizing input")
        exposure = max(-1.0, min(1.0, exposure))
        budget = max(0, equity) * abs(exposure)
        unit = self.fill(math.copysign(1, exposure or 1), reference)
        fixed = self.commission if self.kind == "cash_per_order" else 0
        unit_fee = unit.fee if self.kind != "cash_per_order" else 0
        return math.copysign(max(0, budget - fixed) / (unit.price + unit_fee), exposure)
