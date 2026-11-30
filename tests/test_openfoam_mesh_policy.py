"""Regression cases for native mesh acceptance, including the supplied failure."""

from types import SimpleNamespace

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
