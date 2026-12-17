"""Paid CFD allowance is owner-scoped, weekly, atomic and durable."""

from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timedelta
from uuid import uuid4

import pytest
from fastapi import HTTPException
from fastapi.testclient import TestClient

from backend.app.openfoam_service import Store, account_plan, authenticate, create_app
from backend.app.openfoam_smoke import fixture
from backend.app.supabase_rest import SupabaseUnavailable, VerifiedUser


def complete(store, owner, *, phase="Completed", operation="run", weekly_limit=10):
    request = fixture()
    request.operation = operation
    row = store.submit(owner, request, weekly_limit=weekly_limit)
    store.update(row["id"], phase, "Native acceptance result")
    return request, row


def paid_app(tmp_path, plan="starter", status="active"):
    app = create_app(tmp_path, start_runner=False)
    app.state.worker.update(ready=True, processors=1)
    user = VerifiedUser(uuid4(), "paid@example.test", True)
    app.dependency_overrides[authenticate] = lambda: user
    app.dependency_overrides[account_plan] = lambda: {"plan": plan, "status": status}
    return app, user


def test_public_health_advertises_paid_weekly_limits_not_free_allowance(tmp_path):
    app, _ = paid_app(tmp_path)
    with TestClient(app) as client:
        h = client.get("/health").json()
        assert h["access"] == "paid-accounts" and h["release"] == "climoptix-paid-weekly-1"
        assert h["paidTier"] == {
            "period": "week",
            "completedSimulationLimit": 10,
            "maxCells": 1000000,
            "maxProcessors": 2,
            "maxMemoryGb": 4,
        }
        assert "freeTier" not in h and "simulationQuota" not in h


def test_ten_successful_runs_exhaust_weekly_allowance_and_retries_are_idempotent(tmp_path):
    store, owner = Store(tmp_path), str(uuid4())
    for _ in range(10):
        request, row = complete(store, owner)
    assert store.quota(owner)["remaining"] == 0
    assert store.submit(owner, request)["id"] == row["id"]
    with pytest.raises(HTTPException) as error:
        store.submit(owner, fixture())
    assert error.value.status_code == 429 and "Weekly" in error.value.detail
    assert store.quota(str(uuid4()))["remaining"] == 10


@pytest.mark.parametrize("phase,operation", [("Failed", "run"), ("Cancelled", "run"), ("Completed", "mesh")])
def test_failed_cancelled_and_mesh_only_jobs_do_not_consume_allowance(tmp_path, phase, operation):
    store, owner = Store(tmp_path), str(uuid4())
    complete(store, owner, phase=phase, operation=operation)
    assert store.quota(owner)["completed"] == 0


def test_week_boundary_is_utc_monday_and_previous_weeks_do_not_consume_allowance(tmp_path):
    store, owner = Store(tmp_path), str(uuid4())
    _, row = complete(store, owner)
    reset = datetime.fromisoformat(store.quota(owner)["resetsAt"])
    assert reset.weekday() == 0 and reset.hour == reset.minute == reset.second == 0
    start = reset - timedelta(days=7)
    with store.connect() as db:
        db.execute("UPDATE simulation_completions SET completed=? WHERE job=?", (start.timestamp() - 0.01, row["id"]))
    assert store.quota(owner)["remaining"] == 10
    with store.connect() as db:
        db.execute("UPDATE simulation_completions SET completed=? WHERE job=?", (start.timestamp(), row["id"]))
    assert store.quota(owner)["remaining"] == 9


def test_cleanup_and_restart_do_not_reset_weekly_billing_ledger(tmp_path):
    store, owner = Store(tmp_path), str(uuid4())
    _, row = complete(store, owner)
    with store.connect() as db:
        db.execute("UPDATE jobs SET expires=0 WHERE id=?", (row["id"],))
    store.cleanup()
    assert Store(tmp_path).quota(owner)["completed"] == 1


def test_last_slot_is_atomic_and_shared_by_every_project(tmp_path):
    store, owner = Store(tmp_path), str(uuid4())
    for _ in range(9):
        complete(store, owner)

    def submit(_):
        try:
            return store.submit(owner, fixture())["id"]
        except HTTPException as error:
            return error.status_code

    with ThreadPoolExecutor(max_workers=5) as pool:
        results = list(pool.map(submit, range(5)))
    assert sum(isinstance(result, str) for result in results) == 1
    assert results.count(409) == 4
    active = next(result for result in results if isinstance(result, str))
    store.update(active, "Completed", "Accepted run")
    assert store.quota(owner)["remaining"] == 0


@pytest.mark.parametrize(
    "plan,status", [("free", "free"), ("pro", "canceled"), ("pro", "past_due"), ("unknown", "active")]
)
def test_unpaid_or_inactive_accounts_cannot_submit_or_gain_testing_bypass(tmp_path, monkeypatch, plan, status):
    monkeypatch.setenv("CFD_TEST_ACCOUNT_EMAIL", "paid@example.test")
    app, _ = paid_app(tmp_path, plan, status)
    with TestClient(app) as client:
        caps = client.get("/climoptix/worker/capabilities").json()
        assert not caps["planAccess"] and not caps["run"] and not caps["mesh"]
        assert "testingMode" not in caps
        assert client.post("/climoptix/worker/jobs", json=fixture().model_dump(mode="json")).status_code == 403


def test_paid_account_keeps_owned_results_when_its_allowance_is_exhausted(tmp_path):
    app, user = paid_app(tmp_path)
    for _ in range(10):
        _, row = complete(app.state.store, str(user.id))
    with TestClient(app) as client:
        caps = client.get("/climoptix/worker/capabilities").json()
        assert caps["planAccess"] and not caps["run"] and caps["simulationQuota"]["remaining"] == 0
        assert client.get(f"/climoptix/worker/jobs/{row['id']}").status_code == 200
        assert client.post("/climoptix/worker/jobs", json=fixture().model_dump(mode="json")).status_code == 429


def test_quoted_unlimited_plan_has_no_weekly_or_old_daily_cap_but_one_active_job(tmp_path):
    app, user = paid_app(tmp_path, "climoptix_unlimited")
    for _ in range(22):
        complete(app.state.store, str(user.id), weekly_limit=None)
    with TestClient(app) as client:
        caps = client.get("/climoptix/worker/capabilities").json()
        assert caps["planAccess"] and caps["run"] and caps["simulationQuota"]["limit"] is None
        assert caps["simulationQuota"]["remaining"] is None
        assert client.post("/climoptix/worker/jobs", json=fixture().model_dump(mode="json")).status_code == 200
        assert client.post("/climoptix/worker/jobs", json=fixture().model_dump(mode="json")).status_code == 409


def test_plan_lookup_is_authenticated_owner_scoped_and_fails_closed(monkeypatch):
    user = VerifiedUser(uuid4(), "paid@example.test", True)

    def lookup(self, token, function):
        assert token == "test-token" and function == "climoptix_entitlement"
        return {"plan": "starter", "status": "active"}

    monkeypatch.setattr("backend.app.openfoam_service.SupabaseREST.user_rpc", lookup)
    assert account_plan(user, "Bearer test-token")["plan"] == "starter"

    def offline(*args):
        raise SupabaseUnavailable("Offline")

    monkeypatch.setattr("backend.app.openfoam_service.SupabaseREST.user_rpc", offline)
    with pytest.raises(HTTPException) as error:
        account_plan(user, "Bearer test-token")
    assert error.value.status_code == 503
    with pytest.raises(HTTPException):
        account_plan(user, None)


@pytest.mark.parametrize("failure", ["exception", "numerical", "telemetry", None])
def test_parallel_profile_is_advertised_only_after_all_models_pass(tmp_path, monkeypatch, failure):
    from backend.app import openfoam_smoke

    calls = []

    def execute(root, request, *args):
        if request.operation == "mesh":
            root.mkdir(parents=True)
            (root / "solver.log").write_text("Cells per refinement level:\n    0 100\n    1 80\n")
            return {"accepted": True, "mesh": {}}
        calls.append((request.scenario.resources.cpu, request.scenario.physics.turbulence))
        if request.scenario.resources.cpu == 2 and failure == "exception":
            raise RuntimeError("Native MPI cannot start")
        return {
            "accepted": not (request.scenario.resources.cpu == 2 and failure == "numerical"),
            "artifacts": [{"kind": "vtk"}],
            "mesh": {},
            "convergence": {},
            "conservation": {},
        }

    def telemetry(root):
        ready = not (root.name.startswith("2-") and failure == "telemetry")
        return {
            "balance": {"samples": []} if ready else None,
            "probes": [{"samples": [{"velocityMS": [0, 0, 0], "pressureM2S2": 0}]}] if ready else [],
        }

    monkeypatch.setattr(openfoam_smoke, "execute", execute)
    monkeypatch.setattr(openfoam_smoke, "telemetry", telemetry)
    profile = openfoam_smoke.acceptance(tmp_path / "fresh-acceptance")
    assert profile["processors"] == (1 if failure else 2)
    assert calls[:3] == [(1, "laminar"), (1, "kEpsilon"), (1, "kOmegaSST")]
    assert calls[-1] == (1, "kEpsilon")
    assert len(calls) == (5 if failure else 7)


def test_serial_acceptance_failure_never_enables_execution(tmp_path, monkeypatch):
    from backend.app import openfoam_smoke

    def fail(*args):
        raise RuntimeError("Serial runtime failed")

    monkeypatch.setattr(openfoam_smoke, "execute", fail)
    with pytest.raises(RuntimeError, match="Serial runtime failed"):
        openfoam_smoke.acceptance(tmp_path / "fresh-acceptance")
    assert not (tmp_path / "fresh-acceptance/runtime-profile.json").exists()


@pytest.mark.parametrize("plan", ["starter", "pro", "studio"])
def test_each_standard_paid_plan_rejects_eleventh_run_but_still_allows_mesh(tmp_path, plan):
    app, user = paid_app(tmp_path, plan)
    store, owner = app.state.store, str(user.id)
    for _ in range(10):
        complete(store, owner)
    with TestClient(app) as client:
        caps = client.get("/climoptix/worker/capabilities").json()
        assert caps["mesh"] and not caps["run"] and caps["planAccess"]
        assert client.post("/climoptix/worker/jobs", json=fixture().model_dump(mode="json")).status_code == 429
        mesh = fixture()
        mesh.operation = "mesh"
        response = client.post("/climoptix/worker/jobs", json=mesh.model_dump(mode="json"))
        assert response.status_code == 200
        store.update(response.json()["id"], "Completed", "Checked mesh completed")
        assert store.quota(owner)["completed"] == 10


def test_plan_revoked_after_capabilities_is_rechecked_at_admission(tmp_path):
    app, _ = paid_app(tmp_path)
    plan = {"plan": "pro", "status": "active"}
    app.dependency_overrides[account_plan] = lambda: plan
    with TestClient(app) as client:
        assert client.get("/climoptix/worker/capabilities").json()["run"]
        plan["status"] = "canceled"
        for operation in ("mesh", "run"):
            body = fixture().model_dump(mode="json")
            body["operation"] = operation
            assert client.post("/climoptix/worker/jobs", json=body).status_code == 403
    with app.state.store.connect() as db:
        assert db.execute("SELECT count(*) FROM jobs").fetchone()[0] == 0


@pytest.mark.parametrize("plan", ["starter", "pro", "studio", "climoptix_unlimited"])
def test_no_paid_plan_can_submit_above_one_million_cells(tmp_path, plan):
    app, _ = paid_app(tmp_path, plan)
    body = fixture().model_dump(mode="json")
    body["scenario"]["mesh"]["maxCells"] = 1_000_001
    with TestClient(app) as client:
        response = client.post("/climoptix/worker/jobs", json=body)
        assert response.status_code == 422 and "1000000" in response.text
    with app.state.store.connect() as db:
        assert db.execute("SELECT count(*) FROM jobs").fetchone()[0] == 0


def test_cancel_winning_completion_race_never_consumes_allowance(tmp_path):
    store, owner = Store(tmp_path), str(uuid4())
    row = store.submit(owner, fixture())
    store.update(row["id"], "Running", "Solving")
    assert store.cancel(owner, row["id"])["cancelled"]
    # The numerical solve may finish between the runner's last check and update.
    store.update(row["id"], "Completed", "Accepted")
    assert store.get(owner, row["id"])["phase"] == "Cancelled"
    assert store.quota(owner)["completed"] == 0
    store.update(row["id"], "Completed", "Late duplicate")
    assert Store(tmp_path).quota(owner)["completed"] == 0


def test_completion_winning_cancel_race_remains_exactly_once_and_final(tmp_path):
    store, owner = Store(tmp_path), str(uuid4())
    _, row = complete(store, owner)
    assert store.cancel(owner, row["id"])["phase"] == "Completed"
    store.update(row["id"], "Failed", "Late runner error")
    assert store.get(owner, row["id"])["phase"] == "Completed"
    assert Store(tmp_path).quota(owner)["completed"] == 1


def test_concurrent_cancel_and_completion_agree_with_durable_ledger(tmp_path):
    store, owner = Store(tmp_path), str(uuid4())
    for _ in range(8):
        row = store.submit(owner, fixture())
        store.update(row["id"], "Running", "Solving")
        with ThreadPoolExecutor(max_workers=2) as pool:
            results = [pool.submit(store.cancel, owner, row["id"]),
                       pool.submit(store.update, row["id"], "Completed", "Accepted")]
            for result in results:
                result.result()
        final = store.get(owner, row["id"])
        if final["cancelled"]:
            store.update(row["id"], "Completed", "Runner finishing")
        final = store.get(owner, row["id"])
        with store.connect() as db:
            charged = db.execute("SELECT count(*) FROM simulation_completions WHERE job=?", (row["id"],)).fetchone()[0]
        assert charged == (final["phase"] == "Completed")


def test_cancel_does_not_touch_another_accounts_job(tmp_path):
    store, owner = Store(tmp_path), str(uuid4())
    row = store.submit(owner, fixture())
    with pytest.raises(HTTPException) as error:
        store.cancel(str(uuid4()), row["id"])
    assert error.value.status_code == 404
    assert not store.cancelled(row["id"])


def test_email_verification_cannot_be_disabled_for_cfd(monkeypatch):
    monkeypatch.setenv("REQUIRE_VERIFIED_EMAIL", "false")
    user = VerifiedUser(uuid4(), "unverified@example.test", False)
    monkeypatch.setattr("backend.app.openfoam_service.SupabaseREST.verify_user", lambda *a, **k: user)
    with pytest.raises(HTTPException) as error:
        authenticate("Bearer unverified")
    assert error.value.status_code == 403
