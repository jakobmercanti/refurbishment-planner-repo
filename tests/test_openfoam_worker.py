import hashlib
import json
from uuid import UUID, uuid4

import pytest
from fastapi import HTTPException
from fastapi.testclient import TestClient

from backend.app.cfd_slice_service import view_root
from backend.app.climoptix_provider import PreparationOnlyProvider
from backend.app.openfoam_case import Submission, background_grid, compile_case, validate_submission
from backend.app.openfoam_runtime import convergence, flow_balance, mesh_metrics
from backend.app.openfoam_service import Store, account_plan, authenticate, create_app
from backend.app.openfoam_smoke import fixture
from backend.app.supabase_rest import VerifiedUser


def paid_app(tmp_path):
    app = create_app(tmp_path, start_runner=False)
    app.dependency_overrides[account_plan] = lambda: {"plan": "starter", "status": "active"}
    return app


def test_generated_case_has_canonical_vent_regions_and_si_units(tmp_path):
    request = fixture()
    report = validate_submission(request)
    manifest = compile_case(tmp_path / 'case', request, report)
    assert len(manifest['patches']) == 8
    assert manifest['pressureUnit'] == 'm2/s2'
    stl = (tmp_path / 'case/constant/triSurface/boundary.stl').read_text()
    assert 'vertex 2 ' in stl and 'vertex 2000 ' not in stl
    assert 'flowRateInletVelocity' in (tmp_path / 'case/0/U').read_text()
    assert 'volumetricFlowRate constant 0.005' in (tmp_path / 'case/0/U').read_text()
    assert 'point (1 0.5 0.5)' in (tmp_path / 'case/system/controlDict').read_text()
    control = (tmp_path / 'case/system/controlDict').read_text()
    assert 'type plane;' in control and 'type cuttingPlane;' not in control
    assert all(name.startswith('p_') for name in manifest['patches'].values())


@pytest.mark.parametrize('section,key,value', [
    ('resources', 'cpu', 3), ('resources', 'memoryGb', 5), ('resources', 'wallTimeMinutes', 16),
    ('mesh', 'maxCells', 1000001), ('physics', 'energy', True), ('physics', 'mode', 'transient'),
    ('outputs', 'comfort', True), ('mesh', 'layers', {'enabled': True}),
])
def test_policy_rejects_unsupported_or_unbounded_input(section, key, value):
    request = fixture().model_dump(mode='json')
    request['scenario'][section][key] = value
    with pytest.raises(ValueError):
        validate_submission(Submission.model_validate(request))


def test_stale_fingerprints_rejected():
    request = fixture()
    request.sourceHash = '0'*64
    with pytest.raises(ValueError, match='fingerprint'):
        validate_submission(request)


def test_250_sampling_planes_compile_on_one_axis_without_changing_probe_limit(tmp_path):
    request = fixture()
    request.scenario.postProcessing.x.enabled = True
    request.scenario.postProcessing.x.count = 250
    request.scenario.postProcessing.z.enabled = False
    request = Submission.model_validate_json(request.model_dump_json())
    report = PreparationOnlyProvider().validate_scenario(request.project, request.scenario, request.clientRevision)
    request.sourceHash = report['validation']['sourceHash']
    request.configurationHash = report['validation']['configurationHash']
    checked = validate_submission(request)
    manifest = compile_case(tmp_path / 'case-250', request, checked)
    assert len(manifest['samplingPlanes']) == 250
    assert len({p['id'] for p in manifest['samplingPlanes']}) == 250
    assert (tmp_path / 'case-250/system/controlDict').read_text().count('type plane;') == 250
    request.scenario.postProcessing.z.enabled = True
    with pytest.raises(ValueError, match='250 sampling planes'):
        validate_submission(request)  # total is 251, not 250 per enabled axis
    request.scenario.postProcessing.z.enabled = False
    request.scenario.outputs.probesMm = [(1000, 500, 500)] * 101
    with pytest.raises(ValueError, match='100 probes'):
        validate_submission(request)
    request.scenario.postProcessing.x.count = 251
    with pytest.raises(ValueError, match='250'):
        Submission.model_validate_json(request.model_dump_json())


def test_unsupported_physics_reports_actual_conflicts_and_repair_without_mutation():
    request = fixture()
    request.scenario.physics.energy = True
    request.scenario.physics.co2 = True
    original = request.model_dump()
    with pytest.raises(ValueError) as failure:
        validate_submission(request)
    assert "energy/temperature equation is enabled" in str(failure.value)
    assert "CO2 transport is enabled" in str(failure.value)
    assert "Open Physics" in str(failure.value)
    assert request.model_dump() == original


def test_store_idempotency_conflict_owner_isolation_restart(tmp_path):
    store = Store(tmp_path)
    request, owner = fixture(), str(uuid4())
    job = store.submit(owner, request)
    assert store.submit(owner, request)['id'] == job['id']
    request.scenario.name = 'Different immutable payload'
    with pytest.raises(HTTPException) as conflict:
        store.submit(owner, request)
    assert conflict.value.status_code == 409
    with pytest.raises(HTTPException) as missing:
        store.get(str(uuid4()), job['id'])
    assert missing.value.status_code == 404
    store.update(job['id'], 'Running', 'runtime')
    store.recover()
    assert store.get(owner, job['id'])['phase'] == 'Failed'
    assert Store(tmp_path).get(owner, job['id'])['revision'] == request.clientRevision


def test_live_log_cursor_cancel_and_artifact_integrity(tmp_path):
    app = paid_app(tmp_path)
    owner = VerifiedUser(uuid4(), 'allowed@example.com', True)
    app.dependency_overrides[authenticate] = lambda: owner
    app.state.worker['ready'] = True
    request = fixture()
    with TestClient(app) as client:
        job = client.post('/climoptix/worker/jobs', json=request.model_dump(mode='json')).json()
        root = app.state.store.path(job['id'])
        root.mkdir()
        (root / 'solver.log').write_bytes(b'Time = 1\n')
        response = client.get(f"/climoptix/worker/jobs/{job['id']}/logs?cursor=0")
        assert response.json()['nextCursor'] == 9
        assert response.json()['clientRevision'] == request.clientRevision
        assert client.get(f"/climoptix/worker/jobs/{job['id']}/logs?cursor=10").status_code == 409
        assert client.post(f"/climoptix/worker/jobs/{job['id']}/cancel", json={}).json()['phase'] == 'Cancelled'
        artifact = root / 'native-case.zip'
        artifact.write_bytes(b'original')
        (root / 'result.json').write_text(json.dumps({'artifacts': [{'id': 'native-case', 'path': 'native-case.zip',
            'kind': 'zip', 'size': 8, 'sha256': hashlib.sha256(b'original').hexdigest()}]}))
        assert client.get(f"/climoptix/worker/jobs/{job['id']}/artifacts/native-case").content == b'original'
        artifact.write_bytes(b'modified')
        assert client.get(f"/climoptix/worker/jobs/{job['id']}/artifacts/native-case").status_code == 409
        app.dependency_overrides[authenticate] = lambda: VerifiedUser(uuid4(), 'other@example.com', True)
        assert client.get(f"/climoptix/worker/jobs/{job['id']}").status_code == 404


def test_auth_and_finite_body_are_fail_closed(tmp_path, monkeypatch):
    app = paid_app(tmp_path)
    with TestClient(app) as client:
        assert client.get('/climoptix/worker/capabilities').status_code == 401
        assert client.post('/climoptix/worker/jobs', content='{"x":NaN}',
                           headers={'Content-Type': 'application/json'}).status_code == 422
        assert client.post('/climoptix/worker/jobs', content='{"x":1e400}',
                           headers={'Content-Type': 'application/json'}).status_code == 422
        assert client.post('/climoptix/worker/jobs', content='['*1100+'0'+']'*1100,
                           headers={'Content-Type': 'application/json'}).status_code == 422
        assert client.post('/climoptix/worker/jobs', content='x'*(4*1024**2+1),
                           headers={'Content-Type': 'application/json'}).status_code == 413
    monkeypatch.setenv('CFD_ALLOWED_EMAIL', 'allowed@example.com')
    monkeypatch.setattr('backend.app.openfoam_service.SupabaseREST.verify_user',
                        lambda self, token, **kwargs: VerifiedUser(UUID(int=1), 'other@example.com', False))
    with pytest.raises(HTTPException) as rejected:
        authenticate('Bearer token')
    assert rejected.value.status_code == 403


def test_complete_log_download_is_not_the_loaded_prefix_and_remains_owner_scoped(tmp_path):
    app = paid_app(tmp_path)
    owner = VerifiedUser(uuid4(), 'owner@example.com', True)
    app.dependency_overrides[authenticate] = lambda: owner
    row = app.state.store.submit(str(owner.id), fixture())
    path = app.state.store.path(row['id']) / 'solver.log'
    path.parent.mkdir(parents=True)
    full_log = b'x' * (1024**2 + 17) + b'\nSIMPLE solution converged in 1518 iterations\nEnd\n'
    path.write_bytes(full_log)
    url = f"/climoptix/worker/jobs/{row['id']}/logs?download=true"
    with TestClient(app) as client:
        response = client.get(url)
        assert response.content == full_log
        assert response.headers['cache-control'] == 'no-store'
        assert '.log' in response.headers['content-disposition']
        assert client.get(url.replace('?download=true', '?cursor=0')).json()['nextCursor'] == 128 * 1024
        app.dependency_overrides[authenticate] = lambda: VerifiedUser(uuid4(), 'other@example.com', True)
        assert client.get(url).status_code == 404
        app.dependency_overrides[authenticate] = lambda: owner
        path.write_bytes(b'x' * (8 * 1024**2 + 1))
        assert client.get(url).status_code == 413


def test_convergence_diagnoses_a_plateau_without_confusing_pressure_corrections():
    rows = '\n'.join(f'Solving for {field}, Initial residual = {value}, Final residual = 1e-9'
                     for field, value in [('Ux', '.003'), ('Uy', '.002'), ('Uz', '.002'), ('p', '.02')])
    result = convergence('Time = 2000\n' + rows + '\nSolving for p, Initial residual = 1e-8',
                         1e-4, 'laminar', max_iterations=2000)
    assert not result['converged'] and result['budgetExhausted']
    assert result['aboveTarget'] == ['Ux', 'Uy', 'Uz', 'p']
    assert result['finalInitialResiduals']['p'] == .02


def test_laminar_jet_and_inlet_resolution_are_diagnosed_before_running():
    request = fixture()
    inlet = next(v for v in request.scenario.vents if v.role == 'supply')
    inlet.widthMm, inlet.heightMm, inlet.valueSI = 300, 200, .05
    request.scenario.mesh.ventCellMm = 200
    provider = PreparationOnlyProvider()
    report = provider.validate_scenario(request.project, request.scenario, request.clientRevision)
    issues = {d['code'] for d in report['diagnostics']}
    assert {'laminar-inlet-reynolds', 'vent-resolution'} <= issues
    request.scenario.physics.turbulence = 'kEpsilon'
    request.scenario.mesh.ventCellMm = 50
    report = provider.validate_scenario(request.project, request.scenario, request.clientRevision)
    assert not {'laminar-inlet-reynolds', 'vent-resolution'} & {d['code'] for d in report['diagnostics']}


@pytest.mark.parametrize('value', ['1e999', '-0.001'])
def test_invalid_native_residuals_cannot_be_accepted_or_written_as_json_infinity(value):
    with pytest.raises(ValueError, match='Non-finite or negative'):
        convergence(f'Time = 1\nSolving for Ux, Initial residual = {value}', 1e-4, 'laminar')


@pytest.mark.parametrize('allowed,email,confirmed,status', [
    ('allowed@example.com', 'allowed@example.com', True, 200),
    (' ALLOWED@example.com ', 'allowed@example.com', True, 200),
    ('allowed@example.com', 'other@example.com', True, 200),
    ('allowed@example.com', 'allowed@example.com', False, 403),
    ('', 'allowed@example.com', True, 200),
    ('', '', True, 403),
])
def test_public_workspace_capabilities_require_verified_account(
    tmp_path, monkeypatch, allowed, email, confirmed, status
):
    monkeypatch.setenv('CFD_ALLOWED_EMAIL', allowed)
    owner = VerifiedUser(uuid4(), email, confirmed)
    def verify(self, token, **kwargs):
        assert token == 'test-token'
        assert kwargs['require_confirmed_email'] is True
        return owner
    monkeypatch.setattr('backend.app.openfoam_service.SupabaseREST.verify_user', verify)
    with TestClient(paid_app(tmp_path)) as client:
        response = client.get('/climoptix/worker/capabilities', headers={'Authorization': 'Bearer test-token'})
        assert response.status_code == status
        assert response.headers['cache-control'] == 'no-store'
        if status == 200:
            assert response.json()['namespace'] == str(owner.id)
            # Access does not require a ready/running solver.
            assert response.json()['run'] is False


def test_quality_and_convergence_require_actual_measured_evidence(tmp_path):
    request = fixture()
    text = ('cells: 100\nMesh non-orthogonality Max: 3 average: 1\nMax skewness = 0.2\n'
            'Max aspect ratio = 2\nMin volume = 1e-6\nMesh OK.\n')
    assert mesh_metrics(text, 'p_1 {type patch; nFaces 3; startFace 0;}', {'p_1'}, request.scenario)['cells'] == 100
    with pytest.raises(ValueError):
        mesh_metrics(text.replace('Mesh OK.', 'Failed 1 mesh checks.'), '', {'p_1'}, request.scenario)
    assert not convergence('Time = 1\nSolving for p, Initial residual = 0.1', 1e-5, 'laminar')['converged']
    for name, flux in [('a', -.005), ('b', .005)]:
        folder = tmp_path / f'postProcessing/flux_{name}/0'
        folder.mkdir(parents=True)
        (folder / 'surfaceFieldValue.dat').write_text(f'# Time flux\n10 {flux}\n')
    assert flow_balance(tmp_path, ['a', 'b'], .05)['passed']


def test_worker_requires_email_confirmation_not_only_phone_confirmation(monkeypatch):
    from backend.app.supabase_rest import SupabaseREST

    monkeypatch.setenv('SUPABASE_URL', 'https://auth.example')
    monkeypatch.setenv('SUPABASE_PUBLISHABLE_KEY', 'public-test-key')
    monkeypatch.setenv('REQUIRE_VERIFIED_EMAIL', 'true')
    user = {'id': str(uuid4()), 'email': 'allowed@example.com', 'confirmed_at': '2026-10-24T00:00:00Z',
            'email_confirmed_at': None}
    client = SupabaseREST()
    monkeypatch.setattr(client, '_read', lambda *args, **kwargs: (json.dumps(user).encode(), 200))
    with pytest.raises(PermissionError):
        client.verify_user('opaque', require_confirmed_email=True)
    user['email_confirmed_at'] = '2026-10-24T00:00:00Z'
    assert client.verify_user('opaque', require_confirmed_email=True).email_confirmed


def test_expired_artifacts_keep_idempotency_tombstone(tmp_path):
    store = Store(tmp_path)
    request, owner = fixture(), str(uuid4())
    job = store.submit(owner, request)
    case = store.path(job['id'])
    case.mkdir()
    (case / 'solver.log').write_text('old log')
    store.update(job['id'], 'Completed', 'done')
    with store.connect() as db:
        db.execute('UPDATE jobs SET expires=0 WHERE id=?', (job['id'],))
    store.cleanup()
    assert not case.exists()
    retry = store.submit(owner, request)
    assert retry['id'] == job['id'] and retry['phase'] == 'Stale' and retry['payload'] == ''


def test_clear_results_is_scoped_retryable_and_keeps_completion_accounting(tmp_path):
    app = paid_app(tmp_path)
    store = app.state.store
    account = VerifiedUser(uuid4(), 'allowed@example.com', True)
    app.dependency_overrides[authenticate] = lambda: account
    request = fixture()
    owner = str(account.id)
    job = store.submit(owner, request)
    other = store.submit(str(uuid4()), request)
    case = store.path(job['id'])
    cache = view_root(case)
    case.mkdir()
    cache.mkdir(parents=True)
    (case / 'solver.log').write_text('solver result')
    (cache / 'slice-index.json').write_text('{}')
    data = {'projectId': request.project['projectId'], 'studyIds': [request.studyId]}
    with TestClient(app) as client:
        clear = '/climoptix/worker/results/clear'
        assert client.post(clear, json=data).status_code == 409
        assert case.exists() and cache.exists()
        store.update(job['id'], 'Completed', 'done')
        assert client.post(clear, json={**data, 'projectId': str(uuid4())}).json() == {'cleared': True}
        assert client.post(clear, json={**data, 'studyIds': ['another-study']}).json() == {'cleared': True}
        assert case.exists() and cache.exists()
        for _ in range(2):
            assert client.post(clear, json=data).json() == {'cleared': True}
        assert not case.exists() and not cache.exists()
        assert store.get(other['owner'], other['id'])['phase'] == 'Queued'
        assert client.get('/climoptix/worker/jobs', params={'projectId': data['projectId']}).json() == []
        assert client.get(f"/climoptix/worker/jobs/{job['id']}/logs").status_code == 404
        assert client.get(f"/climoptix/worker/jobs/{job['id']}/artifacts/native-case").status_code == 404
        response = client.get(f"/climoptix/worker/jobs/{job['id']}/slices", params={'projectId': data['projectId']})
        assert response.status_code == 410
    assert store.submit(owner, request)['phase'] == 'Stale'
    assert store.quota(owner)['completed'] == 1


def test_rotated_orthogonal_grid_is_exported_around_the_measured_building(tmp_path):
    request = fixture()
    mesh = request.scenario.mesh
    mesh.alignmentXYDeg = (10, 15)
    mesh.alignmentDeg = 25
    mesh.originMm = (70, -35, 45)
    stamp = PreparationOnlyProvider().validate_scenario(
        request.project, request.scenario, request.clientRevision
    )['validation']
    assert stamp['sourceHash'] == request.sourceHash
    request.configurationHash = stamp['configurationHash']
    report = validate_submission(request)
    vertices, counts = background_grid(report['domain']['boundsMm'], mesh)
    axes = [[vertices[j][i] - vertices[0][i] for i in range(3)] for j in (1, 3, 4)]
    assert all(all(abs(component) > 1 for component in axis) for axis in axes)
    for index, edge in enumerate(axes):
        assert sum(value * value for value in edge) ** 0.5 == pytest.approx(counts[index] * mesh.baseCellMm)
    assert sum(a * b for a, b in zip(axes[0], axes[1], strict=True)) == pytest.approx(0, abs=1e-8)
    compile_case(tmp_path / 'case', request, report)
    assert 'vertices (' in (tmp_path / 'case/system/blockMeshDict').read_text()


def test_reported_laminar_plateau_is_not_confused_with_small_final_equation_residuals():
    # Last outer iteration from the supplied December 15 failure, without case paths or owner data.
    text = """Time = 2000
smoothSolver: Solving for Ux, Initial residual = 0.002561849192, Final residual = 2.06033142e-05
smoothSolver: Solving for Uy, Initial residual = 0.002229007589, Final residual = 1.622910734e-05
smoothSolver: Solving for Uz, Initial residual = 0.002854458058, Final residual = 1.722160147e-05
GAMG: Solving for p, Initial residual = 0.01464021424, Final residual = 4.485062578e-05
GAMG: Solving for p, Initial residual = 0.0002834101399, Final residual = 1.575190387e-06
GAMG: Solving for p, Initial residual = 1.301226228e-05, Final residual = 1.118878167e-07
End
"""
    result = convergence(text, 1e-4, "laminar", max_iterations=2000)
    assert not result["converged"] and result["budgetExhausted"]
    assert result["aboveTarget"] == ["Ux", "Uy", "Uz", "p"]
    assert result["finalInitialResiduals"]["p"] == pytest.approx(.01464021424)
    assert result["finalLinearResiduals"]["p"] == pytest.approx(1.118878167e-7)
    assert all(value < 1e-4 for value in result["finalLinearResiduals"].values())


@pytest.mark.parametrize("value", ["1e999", "-0.01", "nan", "inf"])
def test_invalid_final_equation_residuals_cannot_be_published_as_finite_evidence(value):
    with pytest.raises(ValueError, match="final linear residual"):
        convergence(f"Time = 1\nSolving for Ux, Initial residual = .01, Final residual = {value}", 1e-4, "laminar")


def test_paid_one_million_cell_budget_is_supported_without_increasing_the_requested_mesh_size():
    request = fixture()
    before = request.scenario.mesh.baseCellMm
    request.scenario.mesh.maxCells = 1_000_000
    report = PreparationOnlyProvider().validate_scenario(request.project, request.scenario, request.clientRevision)
    request.sourceHash = report["validation"]["sourceHash"]
    request.configurationHash = report["validation"]["configurationHash"]
    checked = validate_submission(request)
    assert checked["validation"]["errors"] == 0
    assert request.scenario.mesh.baseCellMm == before
