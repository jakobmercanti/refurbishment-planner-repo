import pytest

from backend.app.commercial_entitlements import can_use_electrical_layout, can_use_planner_build


@pytest.mark.parametrize(
    ("plan", "status", "allowed"),
    [
        ("free", "free", True),
        ("starter", "active", True),
        ("pro", "active", True),
        ("studio", "active", True),
        ("future-paid-tier", "active", True),
        ("pro", "trialing", True),
        ("pro", "canceled", True),
        ("free", "active", True),
    ],
)
def test_electrical_layout_is_free_independent_of_subscription(
    plan: str,
    status: str,
    allowed: bool,
) -> None:
    assert can_use_electrical_layout(plan, status) is allowed


def test_electrical_layout_does_not_require_subscription_details() -> None:
    assert can_use_electrical_layout([], "active")
    assert can_use_electrical_layout("starter", None)
    assert can_use_electrical_layout(None, None)


@pytest.mark.parametrize(
    "plan,status", [(None, None), ("free", "free"), ("starter", "active"), ("pro", "canceled"), ([], "active")]
)
def test_planner_build_is_free_and_unlimited_independent_of_account(plan, status):
    assert can_use_planner_build(plan, status)


@pytest.mark.parametrize(
    "plan,status,allowed",
    [
        ("free", "free", False),
        ("starter", "active", True),
        ("pro", "trialing", True),
        ("studio", "active", True),
        ("climoptix_unlimited", "active", True),
        ("climoptix_unlimited", "canceled", False),
        ("pro", "past_due", False),
        ([], "active", False),
        ("unknown", "active", False),
    ],
)
def test_climoptix_requires_a_known_active_paid_plan(plan, status, allowed):
    from backend.app.commercial_entitlements import can_use_climoptix

    assert can_use_climoptix(plan, status) is allowed


def test_quote_only_unlimited_cannot_be_bought_as_a_fixed_or_zero_price_product():
    from pydantic import ValidationError

    from backend.app.commercial_api import CheckoutBody

    with pytest.raises(ValidationError):
        CheckoutBody(product_key="climoptix_unlimited")
