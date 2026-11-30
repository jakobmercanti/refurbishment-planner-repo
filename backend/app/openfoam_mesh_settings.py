"""Shared, whitelisted OpenCFD meshing controls for native cases and ZIPs."""

from geometry.climoptix_models import MeshRecipe


def snap_controls(mesh: MeshRecipe) -> dict[str, int | float | bool]:
    return {
        "nSmoothPatch": 3,
        # Smooth points on refinement interfaces as well as boundary patches.
        "nSmoothInternal": 3,
        "tolerance": mesh.snapToleranceMm / mesh.minCellMm,
        "nSolveIter": mesh.snapIterations,
        "nRelaxIter": 5,
        "nFeatureSnapIter": 10,
        "implicitFeatureSnap": False,
        "explicitFeatureSnap": True,
        "multiRegionFeatureSnap": True,
    }


def mesh_quality_controls(mesh: MeshRecipe) -> dict[str, int | float]:
    return {
        "maxNonOrtho": mesh.maxNonOrthogonality,
        "maxBoundarySkewness": mesh.maxSkewness,
        "maxInternalSkewness": mesh.maxSkewness,
        "maxConcave": 80,
        "minVol": mesh.minVolumeM3,
        "minTetQuality": 1e-15,
        "minArea": -1,
        "minTwist": 0.02,
        "minDeterminant": 0.001,
        "minFaceWeight": 0.02,
        "minVolRatio": 0.01,
        "minTriangleTwist": -1,
        "nSmoothScale": 4,
        "errorReduction": 0.75,
    }
