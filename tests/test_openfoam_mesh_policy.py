"""Regression cases for native mesh acceptance, including the supplied failure."""

from io import BytesIO
from types import SimpleNamespace
from zipfile import ZipFile

import pytest

from backend.app.openfoam_runtime import extended_mesh_diagnostics, mesh_metrics

STRICT_REPORT = """cells: 15526
Mesh non-orthogonality Max: 25.85260266 average: 3.929052025
Max skewness = 0.3362831847 OK.
Max aspect ratio = 1.554722085 OK.
Min volume = 0.00101818849. Max volume = 0.01007557241.
Mesh OK.
End
"""
SHAPE_REPORT = """cells: 15526
***Concave cells (using face planes) found, number of cells: 50
  <<Writing 50 concave cells to set concaveCells
Failed 1 mesh checks.
End
"""


def test_concavity_is_retained_after_independent_native_quality_success():
    scenario = SimpleNamespace(mesh=SimpleNamespace(maxCells=500000, maxNonOrthogonality=65,
                               maxSkewness=4, maxAspectRatio=100, minVolumeM3=1e-15))
    metrics = mesh_metrics(STRICT_REPORT, "p_1 {nFaces 16;}", {"p_1"}, scenario)
    diagnostics = extended_mesh_diagnostics(SHAPE_REPORT, metrics["cells"])
    assert diagnostics["extendedCheck"] == "concavityWarning"
    assert diagnostics["concaveCells"] == 50
    assert "50" in diagnostics["warnings"][0]


def test_concavity_does_not_bypass_a_strict_failure_or_measured_limit():
    scenario = SimpleNamespace(mesh=SimpleNamespace(maxCells=500000, maxNonOrthogonality=65,
                               maxSkewness=4, maxAspectRatio=100, minVolumeM3=1e-15))
    with pytest.raises(ValueError, match="Mesh check failed"):
        mesh_metrics(SHAPE_REPORT, "p_1 {nFaces 16;}", {"p_1"}, scenario)
    with pytest.raises(ValueError, match="Non-orthogonality"):
        mesh_metrics(STRICT_REPORT.replace("25.85260266", "75"), "p_1 {nFaces 16;}", {"p_1"}, scenario)
    with pytest.raises(ValueError, match="expected patch"):
        mesh_metrics(STRICT_REPORT, "p_1 {nFaces 0;}", {"p_1"}, scenario)


@pytest.mark.parametrize("report", [
    SHAPE_REPORT.replace("Failed 1", "Failed 2"),
    SHAPE_REPORT.replace("End", ""),
    SHAPE_REPORT.replace("cells: 15526", "cells: 15527"),
    SHAPE_REPORT.replace("cells: 50", "cells: 15527"),
    SHAPE_REPORT.replace("cells: 50", "cells: 0"),
    SHAPE_REPORT + "FOAM FATAL ERROR: invalid topology\n",
    SHAPE_REPORT.replace("Failed 1", "***Negative cell volume\nFailed 1"),
    SHAPE_REPORT.replace("Concave cells (using face planes)", "Unexpected shape finding"),
    SHAPE_REPORT.replace("Failed 1 mesh checks.", ""),
    "Mesh OK.\n" + SHAPE_REPORT,
])
def test_extended_check_rejects_mixed_unknown_truncated_or_inconsistent_reports(report):
    with pytest.raises(ValueError):
        extended_mesh_diagnostics(report, 15526)


def test_extended_success_stays_distinct_from_a_shape_warning():
    diagnostics = extended_mesh_diagnostics(STRICT_REPORT, 15526)
    assert diagnostics == {"extendedCheck": "passed", "concaveCells": 0, "warnings": []}


@pytest.mark.parametrize("levels", ["", "    0 100\n", "    0 0\n    1 80\n", "    0 100\n    1 0\n"])
def test_startup_rejects_an_ignored_or_uniform_refinement(tmp_path, monkeypatch, levels):
    from backend.app import openfoam_smoke

    def execute(root, request, *args):
        assert request.operation == "mesh"
        root.mkdir(parents=True)
        (root / "solver.log").write_text("Cells per refinement level:\n" + levels)
        return {"accepted": True, "mesh": {}}

    monkeypatch.setattr(openfoam_smoke, "execute", execute)
    with pytest.raises(ValueError, match="expected checked coarse and fine cells"):
        openfoam_smoke.acceptance(tmp_path / "acceptance")
    assert not (tmp_path / "acceptance/runtime-profile.json").exists()


def test_native_and_downloaded_refinement_settings_roundtrip_consistently(tmp_path):
    foamlib = pytest.importorskip("foamlib")
    from backend.app.climoptix_foamlib import settings_package
    from backend.app.openfoam_case import compile_case, validate_submission
    from backend.app.openfoam_smoke import fixture

    request = fixture(local_refinement=True)
    report = validate_submission(request)
    compile_case(tmp_path, request, report)
    native = foamlib.FoamFile.loads((tmp_path / "system/snappyHexMeshDict").read_bytes())
    quality = foamlib.FoamFile.loads((tmp_path / "system/meshQualityDict").read_bytes())
    with ZipFile(BytesIO(settings_package(request.scenario, report))) as archive:
        exported = foamlib.FoamFile.loads(archive.read("settings/system/snappyHexMeshDict"))
    for key in ("nSmoothPatch", "nSmoothInternal", "tolerance", "nSolveIter", "nRelaxIter",
                "nFeatureSnapIter", "implicitFeatureSnap", "explicitFeatureSnap", "multiRegionFeatureSnap"):
        assert native["snapControls"][key] == exported["snapControls"][key]
    assert native["snapControls"]["nSmoothInternal"] == 3
    assert native["snapControls"]["nSolveIter"] == 30
    for key in ("maxNonOrtho", "maxBoundarySkewness", "maxInternalSkewness", "minVol", "minTetQuality",
                "minDeterminant", "minFaceWeight", "minVolRatio"):
        assert native["meshQualityControls"][key] == quality[key] == exported["meshQualityControls"][key]
    assert list(native["geometry"]["refine_0"]["min"]) == pytest.approx([.8, .3, .3])
    assert list(exported["geometry"]["refinement_001"]["min"]) == pytest.approx([.8, .3, .3])
    assert native["castellatedMeshControls"]["refinementRegions"]["refine_0"]["levels"][0][1] == 1
    assert exported["castellatedMeshControls"]["refinementRegions"]["refinement_001"]["levels"][0][1] == 1


@pytest.mark.parametrize("cells,requested,accepted", [(1_000_000, 1_000_000, True),
                                                     (1_000_001, 2_000_000, False),
                                                     (500_001, 500_000, False)])
def test_measured_cell_gate_checks_requested_and_service_limits(cells, requested, accepted):
    scenario = SimpleNamespace(mesh=SimpleNamespace(maxCells=requested, maxNonOrthogonality=65,
                               maxSkewness=4, maxAspectRatio=100, minVolumeM3=1e-15))
    report = STRICT_REPORT.replace("15526", str(cells))
    if accepted:
        assert mesh_metrics(report, "p_1 {nFaces 16;}", {"p_1"}, scenario)["cells"] == cells
    else:
        with pytest.raises(ValueError, match="Cell count"):
            mesh_metrics(report, "p_1 {nFaces 16;}", {"p_1"}, scenario)
