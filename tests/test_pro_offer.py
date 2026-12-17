"""Retired offers cannot be repurchased; existing subscribers remain valid."""
from uuid import uuid4

import pytest
from pydantic import ValidationError

from backend.app import commercial_api
from backend.app.commercial_api import CheckoutBody
from backend.app.commercial_entitlements import can_use_climoptix
from backend.app.stripe_gateway import PACK_KEYS, StripeGateway, StripeUnavailable


@pytest.mark.parametrize("key", ["starter", "pro", "climoptix_unlimited"])
def test_retired_and_quote_only_offers_cannot_start_fixed_price_checkout(key):
    with pytest.raises(ValidationError):
        CheckoutBody(product_key=key)
    gateway = StripeGateway()
    with pytest.raises(StripeUnavailable, match="no longer offered"):
        gateway.create_checkout(price_key=key, mode="subscription", expected_price_pence=2999,
                                user_id=str(uuid4()), email=None, success_url="https://example.test/",
                                cancel_url="https://example.test/", metadata={}, idempotency_key="guard")


def test_catalogue_filters_retired_offers_and_requires_database_listing(monkeypatch):
    class Database:
        database_configured = True

        def select(self, table, query):
            if table == "commercial_plans":
                assert query["active"] == query["listed"] == "eq.true"
                # A stale/misbehaving upstream must not resurrect the old offers.
                return [{"plan_key": key} for key in ("free", "starter", "pro", "studio", "climoptix_unlimited")]
            return []

    monkeypatch.setattr(commercial_api, "supabase_rest", Database)
    assert [plan["plan_key"] for plan in commercial_api.catalogue()["plans"]] == [
        "free", "studio", "climoptix_unlimited"]


def test_current_pro_price_does_not_lose_historical_subscriptions(monkeypatch):
    prices = {"starter": "price_starter", "pro": "price_oldpro", "studio": "price_oldstudio"}
    for key, value in prices.items():
        monkeypatch.setenv("STRIPE_PRICE_" + key.upper(), value)
    monkeypatch.setenv("STRIPE_PRICE_PRO_CURRENT", "price_newpro")
    gateway = StripeGateway()
    assert gateway.price_id("studio") == "price_newpro"
    for key, price in [*prices.items(), ("studio", "price_newpro")]:
        subscription = {"items": {"data": [{"price": {"id": price}, "current_period_start": 100,
                                           "current_period_end": 200}]}}
        assert gateway.subscription_details(subscription) == (key, 100, 200)
        assert can_use_climoptix(key, "active")


def test_current_pro_needs_no_retired_price_configuration(monkeypatch):
    for key in ("STARTER", "PRO", "STUDIO"):
        monkeypatch.delenv("STRIPE_PRICE_" + key, raising=False)
    monkeypatch.setenv("STRIPE_SECRET_KEY", "sk_test_config")
    monkeypatch.setenv("STRIPE_WEBHOOK_SECRET", "whsec_test")
    monkeypatch.setenv("STRIPE_PRICE_PRO_CURRENT", "price_newpro")
    for index, key in enumerate(PACK_KEYS):
        monkeypatch.setenv("STRIPE_PRICE_" + key.upper(), f"price_pack{index}")
    gateway = StripeGateway()
    assert gateway.billing_enabled
    assert gateway.subscription_details({"items": {"data": [{"price": "price_newpro"}]}})[0] == "studio"
