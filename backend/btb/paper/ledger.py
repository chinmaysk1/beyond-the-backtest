"""Account arithmetic independent of storage and strategy execution."""
from __future__ import annotations

import math
from dataclasses import dataclass

from .broker import Fill, SimBroker


@dataclass
class Account:
    cash: float = 1000.0
    position: float = 0.0

    def equity(self, mark: float) -> float:
        return self.cash + self.position * mark

    def apply(self, fill: Fill):
        self.cash -= fill.qty * fill.price + fill.fee
        self.position += fill.qty
        if abs(self.position) < 1e-10:
            self.position = 0.0
        if not math.isfinite(self.cash) or not math.isfinite(self.position):
            raise ValueError("ledger contains non-finite values")


def rebalance(account: Account, exposure: float, reference: float, broker: SimBroker,
              *, reduce_only: bool = False) -> list[Fill]:
    """Close before reversing. Stable exposure is not rebalanced every bar."""
    fills = []
    target = max(-1.0, min(1.0, float(exposure)))
    if not math.isfinite(target):
        raise ValueError("invalid target exposure")
    current = account.position
    if reduce_only:
        if current * target <= 0:
            target = 0.0
        else:
            target = math.copysign(min(abs(target), abs(current * reference / max(account.equity(reference), 1e-9))), target)
    if current and current * target <= 0:
        f = broker.fill(-current, reference)
        account.apply(f)
        fills.append(f)
    desired = broker.quantity(target, account.equity(reference), reference) if target else 0.0
    if reduce_only and abs(desired) > abs(account.position):
        desired = account.position
    delta = desired - account.position
    if abs(delta) > 1e-9:
        f = broker.fill(delta, reference)
        account.apply(f)
        fills.append(f)
    return fills
