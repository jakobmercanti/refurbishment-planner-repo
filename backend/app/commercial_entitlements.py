"""Server-side access policy; subscription state never limits local PlannerBuild."""

ACTIVE_SUBSCRIPTION_STATES = frozenset({"active", "trialing"})
PAID_CLIMOPTIX_PLANS = frozenset({"starter", "pro", "studio", "climoptix_unlimited"})
CLIMOPTIX_WEEKLY_SIMULATIONS = 10
CLIMOPTIX_MAX_CELLS = 1_000_000


def can_use_electrical_layout(plan_key: object, status: object) -> bool:
    return True


def can_use_planner_build(plan_key: object, status: object) -> bool:
    """All PlannerBuild activities are free, including signed-out/offline use."""
    return True


def can_use_climoptix(plan_key: object, status: object) -> bool:
    return (isinstance(plan_key, str) and isinstance(status, str)
            and plan_key in PAID_CLIMOPTIX_PLANS and status in ACTIVE_SUBSCRIPTION_STATES)


def climoptix_weekly_limit(plan_key: str, status: str) -> int | None:
    if not can_use_climoptix(plan_key, status):
        return 0
    return None if plan_key == "climoptix_unlimited" else CLIMOPTIX_WEEKLY_SIMULATIONS
