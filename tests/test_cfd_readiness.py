"""Settings/preflight regressions that must fail before native job dispatch."""

import math

import pytest

from backend.app.climoptix_provider import PreparationOnlyProvider
from backend.app.openfoam_case import validate_submission
from backend.app.openfoam_smoke import fixture
from geometry.climoptix_mesh import background_grid
from geometry.climoptix_models import MeshRecipe


def checked(request):
    report = PreparationOnlyProvider().validate_scenario(request.project, request.scenario, request.clientRevision)
    request.sourceHash = report["validation"]["sourceHash"]
    request.configurationHash = report["validation"]["configurationHash"]
    return report


def test_padded_background_budget_blocks_an_otherwise_small_room_before_dispatch():
    request = fixture()
    request.scenario.mesh.targetCells = 2000
    request.scenario.mesh.maxCells = 3000
    request.scenario.mesh.refinements = []
    report = checked(request)
    assert report["meshRecipe"]["estimate"]["baseCells"] <= 3000
    assert report["meshRecipe"]["estimate"]["backgroundCells"] == 4704
    assert any(d["code"] == "background-cell-budget" and d["severity"] == "error" for d in report["diagnostics"])
    with pytest.raises(ValueError, match="padded background grid"):
        validate_submission(request)


@pytest.mark.parametrize("angles,origin", [
    ((0, 0, 0), (0, 0, 0)), ((10, 15, 25), (70, -35, 45)), ((0, 0, 90), (-50, 300, 0)),
])
def test_preflight_grid_counts_match_compiled_grid_for_every_alignment(angles, origin):
    request = fixture()
    mesh = request.scenario.mesh
    mesh.alignmentXYDeg, mesh.alignmentDeg, mesh.originMm = angles[:2], angles[2], origin
    report = checked(request)
    _, counts = background_grid(report["domain"]["boundsMm"], mesh)
    assert report["meshRecipe"]["estimate"]["backgroundCells"] == math.prod(counts)
    assert report["validation"]["errors"] == 0


@pytest.mark.parametrize("outflow", [0, .00499, .006])
def test_fixed_flow_imbalance_is_blocking_even_inside_the_result_acceptance_tolerance(outflow):
    request = fixture()
    outlet = next(v for v in request.scenario.vents if v.role == "extract")
    outlet.control, outlet.valueSI = "volumeFlow", outflow
    report = checked(request)
    assert any(d["code"] == "flow-imbalance" and d["severity"] == "warning" for d in report["diagnostics"])
    with pytest.raises(ValueError, match="Fixed supply and extract flows"):
        validate_submission(request)
    request.operation = "mesh"
    validate_submission(request)


def test_balanced_fixed_flow_and_pressure_outlet_cases_remain_valid():
    for fixed in (False, True):
        request = fixture()
        if fixed:
            outlet = next(v for v in request.scenario.vents if v.role == "extract")
            outlet.control, outlet.valueSI = "volumeFlow", .005
        report = checked(request)
        assert not any(d["code"] == "flow-imbalance" for d in report["diagnostics"])
        validate_submission(request)


@pytest.mark.parametrize("point", [(0, 500, 500), (1000, 500, 0), (1000, 500, 1000), (2001, 500, 500)])
def test_wall_ceiling_floor_and_outside_probes_are_rejected_with_an_actionable_diagnostic(point):
    request = fixture()
    request.scenario.outputs.probesMm = [point]
    report = checked(request)
    issue = next(d for d in report["diagnostics"] if d["code"] == "invalid-probe")
    assert issue["severity"] == "error" and issue["group"] == "outputs"
    assert "Probe 1" in issue["message"] and "Solver > Post" in issue["repair"]
    with pytest.raises(ValueError, match="Probe 1"):
        validate_submission(request)


def test_probe_in_solid_is_caught_by_preparation_not_only_worker_submission():
    request = fixture()
    def measured(value):
        return {"value": value, "verified": False, "uncertainty_mm": 0, "source_type": "USER_MEASURED"}
    request.project["rooms"][0]["obstacles"] = [{"id": "solid", "name": "Solid block", "fixture_kind": "FURNITURE",
        "representation_key": "measured-block", "center": {"x": 1000, "y": 500}, "base_z_mm": 0,
        "rotation_deg": 0, "dimensions": {k: measured(200) for k in ("width", "depth", "height")}}]
    request.scenario.outputs.probesMm = [(1000, 500, 100)]
    report = checked(request)
    assert any(d["code"] == "invalid-probe" and "solid-object bound" in d["message"] for d in report["diagnostics"])


def test_missing_snap_defaults_are_robust_and_explicit_saved_values_are_preserved():
    defaults = MeshRecipe()
    assert defaults.snapIterations == 30 and defaults.snapToleranceMm / defaults.minCellMm == 2
    explicit = MeshRecipe(snapIterations=7, snapToleranceMm=3)
    assert explicit.snapIterations == 7 and explicit.snapToleranceMm == 3


def test_legacy_low_snap_settings_warn_with_a_repair_without_silently_changing_the_recipe():
    request = fixture()
    request.scenario.mesh.snapToleranceMm, request.scenario.mesh.snapIterations = 2, 5
    report = checked(request)
    issue = next(d for d in report["diagnostics"] if d["code"] == "snap-settings-review")
    assert issue["severity"] == "warning" and issue["group"] == "mesh" and "30" in issue["repair"]
    assert request.scenario.mesh.snapToleranceMm == 2 and request.scenario.mesh.snapIterations == 5


def test_closed_domain_without_airflow_boundaries_is_meshable_but_not_a_native_ventilation_run():
    request = fixture()
    request.scenario.vents = []
    report = checked(request)
    assert report["surface"]["exportable"]
    with pytest.raises(ValueError, match="needs an airflow boundary"):
        validate_submission(request)
    request.operation = "mesh"
    validate_submission(request)
