"""Opt-in native regressions; run with CFD_RUN_NATIVE_TESTS=1 in OpenCFD 2312."""

import os
import shutil
import sys

import pytest

from backend.app.climoptix_defaults import default_setup
from backend.app.climoptix_provider import PreparationOnlyProvider
from backend.app.openfoam_case import validate_submission
from backend.app.openfoam_runtime import execute
from backend.app.openfoam_smoke import acceptance, fixture
from geometry.climoptix_models import Vent

pytestmark = pytest.mark.skipif(
    os.environ.get("CFD_RUN_NATIVE_TESTS") != "1" or sys.platform != "linux" or not shutil.which("checkMesh"),
    reason="Requires explicit opt-in and the native Linux OpenCFD 2312 environment.",
)


def room_fixture(level=1, offset=0):
    request = fixture(local_refinement=True).model_copy(update={"operation": "mesh"})
    # Non-grid-aligned dimensions from the reported room bounds. These are a
    # synthetic regression room, not a reconstruction of the user's project.
    room = request.project["rooms"][0]
    low, high, depth = -4782.363415, 3423.882723, 5538.822651
    room["vertices"] = [{"x": x, "y": y} for x, y in ((low, 0), (high, 0), (high, depth), (low, depth))]
    room["wall_height"]["value"] = 2400
    mesh = request.scenario.mesh
    mesh.baseCellMm, mesh.minCellMm, mesh.maxCellMm = 200, 50, 400
    mesh.maxCells, mesh.targetCells = 500000, 30000
    for field in ("wallCellMm", "ventCellMm", "jetCellMm", "openingCellMm", "objectCellMm", "wakeCellMm"):
        setattr(mesh, field, 200)
    mesh.snapToleranceMm = 100
    mesh.originMm = (low, 0, 0)
    region = mesh.refinements[0]
    region.centerMm = ((low + high) / 2 + offset, depth / 2 + offset, 1200 + offset)
    region.sizeMm, region.level, region.cellMm = (1600, 1000, 1000), level, 200 / 2**level
    if level == 0:
        mesh.refinements = []
    request.scenario.vents = []
    provider = PreparationOnlyProvider()
    report = provider.validate_scenario(request.project, request.scenario, request.clientRevision)
    walls = [patch for patch in report["patches"] if patch["kind"] == "wall" and abs(patch["normal"][0]) > .9]
    request.scenario.vents = [
        Vent(id=f"device-{i}", name=f"Device {i}", role="supply" if p["normal"][0] < 0 else "extract",
             host={"patchId": p["id"]}, widthMm=800, heightMm=800,
             control="volumeFlow" if p["normal"][0] < 0 else "pressure",
             valueSI=.005 if p["normal"][0] < 0 else 0)
        for i, p in enumerate(walls)
    ]
    report = provider.validate_scenario(request.project, request.scenario, request.clientRevision)
    request.sourceHash = report["validation"]["sourceHash"]
    request.configurationHash = report["validation"]["configurationHash"]
    return request


@pytest.mark.parametrize("level,offset", [(0, 0), (1, 0), (1, 73), (2, 73)])
def test_room_with_internal_refinement_passes_native_quality(tmp_path, level, offset):
    request = room_fixture(level, offset)
    result = execute(tmp_path / "case", request, validate_submission(request), lambda *_: None, lambda: False)
    assert result["accepted"] and result["mesh"]["finiteVolumeQualityPassed"]
    assert result["mesh"]["minVolumeM3"] > 0
    log = (tmp_path / "case/solver.log").read_text()
    assert "--- checkMesh -allTopology -meshQuality ---" in log
    assert "--- checkMesh -allGeometry -allTopology -meshQuality ---" in log


@pytest.mark.parametrize("wall_axis", [0, 1])
def test_stronger_floor_jet_and_two_wall_vents_converge(tmp_path, wall_axis):
    request = room_fixture()
    request.operation = "run"
    request.scenario.physics.turbulence = "kEpsilon"
    request.scenario.physics.numerics.maxIterations = 2000
    provider = PreparationOnlyProvider()
    report = provider.validate_scenario(request.project, request.scenario, request.clientRevision)
    if wall_axis == 1:
        # Also cover offset ports on the other pair of walls, matching the
        # orientation of the reported wall supply/outlet rather than only X.
        walls = [p for p in report["patches"] if p["kind"] == "wall" and abs(p["normal"][1]) > .9]
        request.scenario.vents = [
            Vent(id=f"wall-{i}", name=f"Wall {i}", role="supply" if p["normal"][1] < 0 else "extract",
                 host={"patchId": p["id"], "u": .8 if p["normal"][1] < 0 else .35,
                       "v": .53 if p["normal"][1] < 0 else .62}, widthMm=800, heightMm=800,
                 control="volumeFlow" if p["normal"][1] < 0 else "pressure", valueSI=.005 if p["normal"][1] < 0 else 0)
            for i, p in enumerate(walls)
        ]
    floor = next(p for p in report["patches"] if p["kind"] == "floor")
    request.scenario.vents.append(Vent(id="floor-supply", name="Floor supply", role="supply",
        host={"patchId": floor["id"], "u": .12, "v": .45}, widthMm=300, heightMm=200,
        control="volumeFlow", valueSI=.05))
    report = provider.validate_scenario(request.project, request.scenario, request.clientRevision)
    request.sourceHash = report["validation"]["sourceHash"]
    request.configurationHash = report["validation"]["configurationHash"]
    result = execute(tmp_path / "case", request, validate_submission(request), lambda *_: None, lambda: False)
    print("three-vent native acceptance:", result["convergence"], result["conservation"], flush=True)
    assert result["accepted"]


def test_runtime_acceptance_requires_native_mesh_solves_and_telemetry(tmp_path):
    profile = acceptance(tmp_path / "acceptance")
    assert profile["processors"] in (1, 2)


@pytest.mark.parametrize("add_floor_jet", [False, True])
def test_restored_defaults_mesh_and_converge_with_optional_strong_jet(tmp_path, add_floor_jet):
    request = room_fixture()
    request.operation = "run"
    request.scenario = default_setup(request.project, request.scenario, request.clientRevision)
    provider = PreparationOnlyProvider()
    if add_floor_jet:
        report = provider.validate_scenario(request.project, request.scenario, request.clientRevision)
        floor = next(p for p in report["patches"] if p["kind"] == "floor")
        request.scenario.vents.append(Vent(id="floor-jet", name="Floor jet", role="supply",
            host={"patchId": floor["id"], "u": .12, "v": .45}, widthMm=300, heightMm=200,
            control="volumeFlow", valueSI=.05))
    report = provider.validate_scenario(request.project, request.scenario, request.clientRevision)
    request.sourceHash = report["validation"]["sourceHash"]
    request.configurationHash = report["validation"]["configurationHash"]
    result = execute(tmp_path / "case", request, validate_submission(request), lambda *_: None, lambda: False)
    print("restored defaults native acceptance:", result["convergence"], result["conservation"], flush=True)
    assert result["accepted"]


@pytest.mark.parametrize("shape", ["triangle", "rotated", "sloping-office"])
def test_fresh_defaults_converge_on_simple_non_axis_aligned_geometry(tmp_path, shape):
    import math

    request = fixture()
    if shape == "sloping-office":
        from geometry.climoptix_models import Scenario
        from scripts.audit_climoptix import example_projects

        request.project = example_projects()[shape]
        request.scenario = Scenario.model_validate(request.project["cfdScenarios"][0])
        request.studyId = request.scenario.id
    else:
        points = ([(0, 0), (2000, 0), (1000, 2000)] if shape == "triangle"
                  else [(0, 0), (2000, 0), (2000, 1000), (0, 1000)])
        angle = math.radians(27) if shape == "rotated" else 0
        request.project["rooms"][0]["vertices"] = [{"x": x * math.cos(angle) - y * math.sin(angle),
                                                     "y": x * math.sin(angle) + y * math.cos(angle)} for x, y in points]
    request.scenario = default_setup(request.project, request.scenario, request.clientRevision)
    report = PreparationOnlyProvider().validate_scenario(request.project, request.scenario, request.clientRevision)
    request.sourceHash = report["validation"]["sourceHash"]
    request.configurationHash = report["validation"]["configurationHash"]
    result = execute(tmp_path / "case", request, validate_submission(request), lambda *_: None, lambda: False)
    print(shape, result["mesh"]["cells"], result["convergence"], result["conservation"], flush=True)
    assert result["accepted"] and result["mesh"]["finiteVolumeQualityPassed"]
