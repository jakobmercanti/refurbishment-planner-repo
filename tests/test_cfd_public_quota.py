"""Public CFD allowance is owner-scoped, durable and charged on accepted runs only."""

from concurrent.futures import ThreadPoolExecutor
from uuid import uuid4

import pytest
from fastapi import HTTPException
from fastapi.testclient import TestClient

from backend.app.openfoam_service import Store, authenticate, create_app
from backend.app.openfoam_smoke import fixture
from backend.app.supabase_rest import VerifiedUser


def complete(store, owner, *, phase="Completed", operation="run"):
    request = fixture()
    request.operation = operation
    row = store.submit(owner, request)
    store.update(row["id"], phase, "Native acceptance result")
    return request, row


def test_public_health_identifies_release_and_limits_without_exposing_account_usage(tmp_path):
    app = create_app(tmp_path, start_runner=False)
    with TestClient(app) as client:
        response = client.get("/health")
        assert response.status_code == 503
        health = response.json()
        assert health["meshCheckPolicy"] == "native-quality-v2"
        assert health["release"] == "climoptix-public-free-1"
        assert health["access"] == "verified-accounts"
        assert health["executionReady"] is False and health["validatedProcessors"] == 0
        assert health["freeTier"] == {
            "period": "lifetime", "completedSimulationLimit": 5,
            "maxCells": 500000, "maxProcessors": 2, "maxMemoryGb": 4,
        }
        assert "simulationQuota" not in health and "namespace" not in health
        assert client.get("/climoptix/worker/capabilities").status_code == 401
        app.state.worker.update(ready=True, processors=1)
        assert client.get("/health").status_code == 200
        assert client.get("/health").json()["validatedProcessors"] == 1
        app.state.worker.update(ready=False, reason="Native acceptance failed")
        assert client.get("/health").status_code == 503


def test_five_completed_runs_reject_new_run_and_mesh_but_allow_idempotent_retry(tmp_path):
    store, owner = Store(tmp_path), str(uuid4())
    for _ in range(5):
        request, row = complete(store, owner)
    assert store.quota(owner) == {"tier": "free", "period": "lifetime", "limit": 5, "completed": 5, "remaining": 0}
    assert store.submit(owner, request)["id"] == row["id"]
    store.update(row["id"], "Completed", "Repeated completion is not a new charge")
    assert store.quota(owner)["completed"] == 5
    for operation in ("run", "mesh"):
        new = fixture()
        new.operation = operation
        with pytest.raises(HTTPException) as failure:
            store.submit(owner, new)
        assert failure.value.status_code == 429 and "five completed" in failure.value.detail
    assert store.quota(owner)["completed"] == 5
    assert store.submit(str(uuid4()), fixture())["phase"] == "Queued"


def test_failed_cancelled_mesh_and_expiry_do_not_reset_or_spend_allowance(tmp_path):
    store, owner = Store(tmp_path), str(uuid4())
    for phase, operation in (("Failed", "run"), ("Cancelled", "run"), ("Completed", "mesh")):
        complete(store, owner, phase=phase, operation=operation)
    assert store.quota(owner)["completed"] == 0
    request, row = complete(store, owner)
    with store.connect() as db:
        db.execute("UPDATE jobs SET expires=0")
    store.cleanup()
    restarted = Store(tmp_path)
    assert restarted.quota(owner)["completed"] == 1
    assert restarted.submit(owner, request)["phase"] == "Stale"
    assert restarted.quota(owner)["completed"] == 1
    assert restarted.get(owner, row["id"])["payload"] == ""


def test_quota_is_shared_across_projects_and_final_slot_is_atomic(tmp_path):
    store, owner = Store(tmp_path), str(uuid4())
    for _ in range(4):
        complete(store, owner)
    requests = [fixture(), fixture()]
    # Both immutable submissions use different projects; neither creates a new allowance.
    for request in requests:
        project = str(uuid4())
        request.project["projectId"] = project
        request.scenario.sourceBuildingId = project
        from backend.app.climoptix_provider import PreparationOnlyProvider
        report = PreparationOnlyProvider().validate_scenario(request.project, request.scenario, request.clientRevision)
        request.sourceHash = report["validation"]["sourceHash"]
        request.configurationHash = report["validation"]["configurationHash"]

    def submit(request):
        try:
            return store.submit(owner, request)
        except HTTPException as error:
            return error.status_code

    with ThreadPoolExecutor(max_workers=2) as executor:
        results = list(executor.map(submit, requests))
    assert sum(not isinstance(result, int) for result in results) == 1
    assert 409 in results
    accepted = next(result for result in results if not isinstance(result, int))
    store.update(accepted["id"], "Completed", "Accepted final run")
    assert store.quota(owner)["remaining"] == 0
    with pytest.raises(HTTPException) as error:
        store.submit(owner, fixture())
    assert error.value.status_code == 429


def test_upgrade_backfills_retained_completed_runs_once(tmp_path):
    store, owner = Store(tmp_path), str(uuid4())
    complete(store, owner)
    complete(store, owner, phase="Failed")
    complete(store, owner, operation="mesh")
    with store.connect() as db:
        # Emulate the old schema before quota accounting was installed.
        db.execute("DROP TABLE simulation_completions")
    assert Store(tmp_path).quota(owner)["completed"] == 1
    assert Store(tmp_path).quota(owner)["completed"] == 1


def test_exhausted_user_keeps_capabilities_and_owned_results_but_cannot_run(tmp_path):
    app = create_app(tmp_path, start_runner=False)
    owner = VerifiedUser(uuid4(), "public@example.com", True)
    app.dependency_overrides[authenticate] = lambda: owner
    app.state.worker.update(ready=True, reason="Native runtime ready")
    for _ in range(5):
        _, row = complete(app.state.store, str(owner.id))
    with TestClient(app) as client:
        response = client.get("/climoptix/worker/capabilities")
        assert response.status_code == 200
        caps = response.json()
        assert caps["connected"] and not caps["mesh"] and not caps["run"]
        assert caps["namespace"] == str(owner.id) and caps["simulationQuota"]["remaining"] == 0
        assert client.get(f"/climoptix/worker/jobs/{row['id']}").status_code == 200
        assert client.post("/climoptix/worker/jobs", json=fixture().model_dump(mode="json")).status_code == 429
        app.dependency_overrides[authenticate] = lambda: VerifiedUser(uuid4(), "other@example.com", True)
        assert client.get("/climoptix/worker/capabilities").json()["simulationQuota"]["completed"] == 0
        assert client.get(f"/climoptix/worker/jobs/{row['id']}").status_code == 404


def test_only_the_configured_verified_account_can_submit_beyond_test_quotas(tmp_path, monkeypatch):
    monkeypatch.setenv("CFD_TEST_ACCOUNT_EMAIL", "Tester@example.com")
    monkeypatch.setattr("backend.app.openfoam_service.validate_submission", lambda *args, **kwargs: None)
    app = create_app(tmp_path, start_runner=False)
    app.state.worker.update(ready=True)
    store = app.state.store
    tester = VerifiedUser(uuid4(), "tester@example.com", True)
    ordinary = VerifiedUser(uuid4(), "tester+other@example.com", True)
    for _ in range(15):
        complete(store, str(tester.id), operation="mesh")
    for _ in range(5):
        complete(store, str(tester.id))
        complete(store, str(ordinary.id))
    with TestClient(app) as client:
        app.dependency_overrides[authenticate] = lambda: tester
        caps = client.get("/climoptix/worker/capabilities").json()
        assert caps["testingMode"] and caps["mesh"] and caps["run"]
        assert "simulationQuota" not in caps
        job = client.post("/climoptix/worker/jobs", json=fixture().model_dump(mode="json"))
        assert job.status_code == 200
        assert client.post("/climoptix/worker/jobs", json=fixture().model_dump(mode="json")).status_code == 409
        store.update(job.json()["id"], "Completed", "Testing run")
        mesh = fixture()
        mesh.operation = "mesh"
        assert client.post("/climoptix/worker/jobs", json=mesh.model_dump(mode="json")).status_code == 200
        assert store.quota(str(tester.id))["completed"] == 6

        for account in (ordinary, VerifiedUser(tester.id, tester.email, False)):
            app.dependency_overrides[authenticate] = lambda account=account: account
            caps = client.get("/climoptix/worker/capabilities").json()
            assert "testingMode" not in caps and not caps["run"] and not caps["mesh"]
            assert client.post("/climoptix/worker/jobs", json=fixture().model_dump(mode="json")).status_code == 429


def test_runtime_cpu_gate_rejects_unvalidated_parallel_but_preserves_accepted_retries(tmp_path):
    app = create_app(tmp_path, start_runner=False)
    owner = VerifiedUser(uuid4(), "public@example.com", True)
    app.dependency_overrides[authenticate] = lambda: owner
    app.state.worker.update(ready=True, reason="Serial validated", processors=1)
    request = fixture(cpu=2)
    with TestClient(app) as client:
        assert client.get("/climoptix/worker/capabilities").json()["limits"]["cpu"] == 1
        response = client.post("/climoptix/worker/jobs", json=request.model_dump(mode="json"))
        assert response.status_code == 422 and "validated at most 1" in response.json()["detail"]
        # Previously accepted jobs remain recoverable after a deployment reduces its profile.
        existing = app.state.store.submit(str(owner.id), request, max_cpu=2)
        app.state.store.update(existing["id"], "Completed", "Earlier validated deployment")
        response = client.post("/climoptix/worker/jobs", json=request.model_dump(mode="json"))
        assert response.status_code == 200 and response.json()["id"] == existing["id"]
        assert app.state.store.quota(str(owner.id))["completed"] == 1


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
        return {"accepted": not (request.scenario.resources.cpu == 2 and failure == "numerical"),
                "artifacts": [{"kind": "vtk"}], "mesh": {}, "convergence": {}, "conservation": {}}

    def telemetry(root):
        ready = not (root.name.startswith("2-") and failure == "telemetry")
        return {"balance": {"samples": []} if ready else None,
                "probes": [{"samples": [{"velocityMS": [0, 0, 0], "pressureM2S2": 0}]}] if ready else []}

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
