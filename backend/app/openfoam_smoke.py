"""Trusted runtime acceptance fixture, using the SAME compiler and execution path.

No authentication bypass or HTTP route is exposed for this administrator fixture.
"""

from __future__ import annotations

import json
import re
import shutil
from datetime import UTC, datetime
from pathlib import Path
from uuid import uuid4

from backend.app.climoptix_provider import PreparationOnlyProvider
from backend.app.openfoam_case import Submission, validate_submission
from backend.app.openfoam_runtime import execute
from backend.app.openfoam_telemetry import telemetry
from geometry.climoptix_models import Scenario, Vent


def fixture(cpu: int = 1, turbulence: str = "laminar", *, local_refinement: bool = False) -> Submission:
    now = datetime.now(UTC).isoformat()

    def measured(value):
        return {"value": value, "verified": False, "uncertainty_mm": 0, "source_type": "USER_MEASURED"}

    project = {
        "schemaVersion": 1,
        "projectId": "949d7ba0-05f1-4d89-a98f-0654715bcdb7",
        "name": "Worker acceptance",
        "units": "mm",
        "createdAt": now,
        "updatedAt": now,
        "generated": False,
        "floorplan": None,
        "assets": [],
        "assetInstances": [],
        "rooms": [
            {
                "id": "room",
                "name": "Acceptance room",
                "version": 1,
                "vertices": [{"x": 0, "y": 0}, {"x": 2000, "y": 0}, {"x": 2000, "y": 1000}, {"x": 0, "y": 1000}],
                "wall_height": measured(1000),
                "wall_thickness": measured(100),
                "openings": [],
                "obstacles": [],
            }
        ],
    }
    scenario = Scenario(
        id="acceptance",
        name="Runtime acceptance",
        sourceBuildingId=project["projectId"],
        createdAt=now,
        updatedAt=now,
        seed={"floorId": "floor-ground", "roomId": "room"},
        resources={"cpu": cpu, "memoryGb": 4, "wallTimeMinutes": 5, "storageGb": 1, "retentionDays": 1},
        mesh={
            "baseCellMm": 100,
            "minCellMm": 25,
            "maxCellMm": 200,
            "targetCells": 10000,
            "maxCells": 100000,
            "wallCellMm": 100,
            "ventCellMm": 50,
            "jetCellMm": 100,
            "snapToleranceMm": 50,
            "snapIterations": 30,
            "refinements": [
                {
                    "id": "central-acceptance" if local_refinement else "uniform-acceptance",
                    "name": "Central refinement box" if local_refinement else "Uniform acceptance mesh",
                    "shape": "box",
                    "centerMm": [1000, 500, 500],
                    "sizeMm": [400, 400, 400] if local_refinement else [3000, 2000, 2000],
                    "cellMm": 50,
                    "level": 1,
                }
            ],
        },
        physics={
            "turbulence": turbulence,
            "numerics": {"maxIterations": 1500, "residualTarget": 1e-4, "writeEveryIterations": 50},
        },
        postProcessing={"z": {"enabled": True, "count": 1}},
        outputs={"probesMm": [(1000, 500, 500)]},
    )
    report = PreparationOnlyProvider().validate_scenario(project, scenario, "a" * 64)
    # Opposed, wall-hosted devices exercise the canonical vent-hole adapter.
    walls = [p for p in report["patches"] if p["kind"] == "wall" and abs(p["normal"][0]) > 0.9]
    scenario.vents = [
        Vent(
            id=f"device-{i}",
            name=f"Device {i}",
            role="supply" if p["normal"][0] < 0 else "extract",
            host={"patchId": p["id"]},
            widthMm=800,
            heightMm=800,
            control="volumeFlow" if p["normal"][0] < 0 else "pressure",
            valueSI=0.005 if p["normal"][0] < 0 else 0,
        )
        for i, p in enumerate(walls)
    ]
    report = PreparationOnlyProvider().validate_scenario(project, scenario, "a" * 64)
    return Submission(
        contractVersion=1,
        dialect="OpenCFD-v2312",
        sourceUnits="mm",
        submissionId=uuid4(),
        operation="run",
        studyId=scenario.id,
        clientRevision="a" * 64,
        sourceHash=report["validation"]["sourceHash"],
        configurationHash=report["validation"]["configurationHash"],
        thermalApplication=None,
        project=project,
        scenario=scenario,
    )


def multi_inlet_fixture() -> Submission:
    request = fixture(turbulence="kEpsilon", local_refinement=True)
    room = request.project["rooms"][0]
    room["vertices"] = [{"x": x, "y": y} for x, y in ((0, 0), (8000, 0), (8000, 5500), (0, 5500))]
    room["wall_height"]["value"] = 2400
    mesh = request.scenario.mesh
    mesh.baseCellMm, mesh.minCellMm, mesh.maxCellMm = 200, 50, 400
    mesh.maxCells, mesh.targetCells = 500000, 30000
    for field in ("wallCellMm", "ventCellMm", "jetCellMm", "openingCellMm", "objectCellMm", "wakeCellMm"):
        setattr(mesh, field, 200)
    mesh.snapToleranceMm = 100
    mesh.refinements[0].centerMm = (4000, 2750, 1200)
    mesh.refinements[0].sizeMm = (1600, 1000, 1000)
    mesh.refinements[0].cellMm = 100
    request.scenario.physics.numerics.maxIterations = 2000
    request.scenario.vents = []
    provider = PreparationOnlyProvider()
    report = provider.validate_scenario(request.project, request.scenario, request.clientRevision)
    walls = [p for p in report["patches"] if p["kind"] == "wall" and abs(p["normal"][0]) > .9]
    request.scenario.vents = [
        Vent(id=f"device-{i}", name=f"Device {i}", role="supply" if p["normal"][0] < 0 else "extract",
             host={"patchId": p["id"]}, widthMm=800, heightMm=800,
             control="volumeFlow" if p["normal"][0] < 0 else "pressure", valueSI=.005 if p["normal"][0] < 0 else 0)
        for i, p in enumerate(walls)
    ]
    floor = next(p for p in report["patches"] if p["kind"] == "floor")
    request.scenario.vents.append(Vent(id="floor-supply", name="Floor supply", role="supply",
        host={"patchId": floor["id"], "u": .12, "v": .45}, widthMm=300, heightMm=200,
        control="volumeFlow", valueSI=.05))
    report = provider.validate_scenario(request.project, request.scenario, request.clientRevision)
    request.sourceHash = report["validation"]["sourceHash"]
    request.configurationHash = report["validation"]["configurationHash"]
    return request


def acceptance(root: Path, cancelled=lambda: False):
    # Runtime acceptance repeats on each startup; no saved flag can enable a
    # different binary or modified compiler without exercising it again.
    if root.exists():
        shutil.rmtree(root)
    root.mkdir(parents=True)
    results = []
    # An internal box must produce a real coarse/fine transition, rather than
    # silently ignoring the user's region or only validating a uniform mesh.
    request = fixture(local_refinement=True).model_copy(update={"operation": "mesh"})
    case = root / "central-refinement"
    result = execute(
        case, request, validate_submission(request),
        lambda phase, message: print(f"acceptance central refinement: {phase}: {message}", flush=True),
        cancelled,
    )
    log = (case / "solver.log").read_text(errors="replace")
    tables = re.findall(r"(?m)^[ \t]*Cells per refinement level:[ \t]*\r?\n"
                        r"((?:[ \t]*\d+[ \t]+\d+[ \t]*\r?\n)+)", log)
    counts = dict(re.findall(r"(?m)^\s*(\d+)\s+(\d+)\s*$", tables[-1])) if tables else {}
    if not result["accepted"] or int(counts.get("0", 0)) <= 0 or int(counts.get("1", 0)) <= 0:
        raise ValueError("Native central refinement acceptance failed: expected checked coarse and fine cells.")
    results.append({"operation": "mesh", "fixture": "central-refinement", "mesh": result["mesh"]})
    parallel_unavailable = False
    # Two-processor execution must pass the actual deployed runtime too, not
    # merely a local compile or a serial substitute for a parallel request.
    for cpu, turbulence in ((cpu, model) for cpu in (1, 2) for model in ("laminar", "kEpsilon", "kOmegaSST")):
        request = fixture(cpu, turbulence)
        report = validate_submission(request)
        case = root / f"{cpu}-{turbulence}"
        try:
            result = execute(
                case,
                request,
                report,
                lambda phase, message, c=cpu, t=turbulence: print(
                    f"acceptance {c} {t}: {phase}: {message}", flush=True
                ),
                cancelled,
            )
        except Exception:
            # This is a server-owned fixture log; it never receives auth config.
            if (case / "solver.log").exists():
                print((case / "solver.log").read_text(errors="replace")[-6000:], flush=True)
            if cpu > 1 and not cancelled():
                parallel_unavailable = True
                print("Two-processor acceptance failed; advertising validated serial execution only.", flush=True)
                break
            raise
        if not result["accepted"] or not any(a["kind"] == "vtk" for a in result["artifacts"]):
            print(
                "Acceptance native outputs:",
                [str(p.relative_to(case)) for p in (case / "postProcessing").rglob("*") if p.is_file()][:30],
                flush=True,
            )
            if cpu > 1 and not cancelled():
                parallel_unavailable = True
                print("Two-processor numerical acceptance failed; "
                      "advertising validated serial execution only.", flush=True)
                break
            raise ValueError(
                f"Runtime acceptance failed for {cpu} CPU / {turbulence}: "
                f"{result.get('convergence')} {result.get('conservation')}; artifacts={result['artifacts']}"
            )
        measured = telemetry(case)
        if not measured["balance"] or len(measured["probes"]) != 1 or not any(
            sample["velocityMS"] is not None and sample["pressureM2S2"] is not None
            for sample in measured["probes"][0]["samples"]
        ):
            if cpu > 1 and not cancelled():
                parallel_unavailable = True
                print("Two-processor telemetry acceptance failed; "
                      "advertising validated serial execution only.", flush=True)
                break
            raise ValueError(f"Native probe/flux telemetry acceptance failed for {turbulence}.")
        results.append(
            {
                "cpu": cpu,
                "turbulence": turbulence,
                "mesh": result["mesh"],
                "convergence": result["convergence"],
                "conservation": result["conservation"],
                "telemetry": measured,
            }
        )
    request = multi_inlet_fixture()
    case = root / "multiple-inlets"
    result = execute(case, request, validate_submission(request),
                     lambda phase, message: print(f"acceptance multiple inlets: {phase}: {message}", flush=True),
                     cancelled)
    measured = telemetry(case)
    if (not result["accepted"] or not any(a["kind"] == "vtk" for a in result["artifacts"])
        or not measured["balance"] or len(measured["probes"]) != 1 or not any(
            sample["velocityMS"] is not None and sample["pressureM2S2"] is not None
            for sample in measured["probes"][0]["samples"])):
        raise ValueError("Native multiple-inlet ventilation acceptance failed.")
    results.append({"cpu": 1, "turbulence": "kEpsilon", "fixture": "multiple-inlets", "mesh": result["mesh"],
                    "convergence": result["convergence"], "conservation": result["conservation"], "telemetry": measured})
    (root / "acceptance.json").write_text(json.dumps(results, indent=2))
    profile = {"processors": 1 if parallel_unavailable else 2}
    (root / "runtime-profile.json").write_text(json.dumps(profile))
    print("OpenFOAM runtime acceptance passed", flush=True)
    return profile


if __name__ == "__main__":
    import sys

    acceptance(Path(sys.argv[1]))
