"""Shared physical background grid used by preparation and native compilation."""

import math
from collections.abc import Sequence
from itertools import product

from geometry.climoptix_models import MeshRecipe


def background_grid(bounds_mm: Sequence[Sequence[float]], mesh: MeshRecipe) -> tuple[list[list[float]], list[int]]:
    """Fit the checked domain bounds in grid coordinates, with two cells of padding per side."""
    origin = mesh.originMm
    angles = (*(mesh.alignmentXYDeg or (0, 0)), mesh.alignmentDeg)
    rotations = [(math.cos(math.radians(angle)), math.sin(math.radians(angle))) for angle in angles]

    def rotate(point: Sequence[float], *, inverse: bool = False) -> list[float]:
        result = list(point)
        for axis in (range(2, -1, -1) if inverse else range(3)):
            cosine, sine = rotations[axis]
            if inverse:
                sine = -sine
            u, v = (axis + 1) % 3, (axis + 2) % 3
            result[u], result[v] = cosine * result[u] - sine * result[v], sine * result[u] + cosine * result[v]
        return result

    corners = [rotate([coord - origin[i] for i, coord in enumerate(point)], inverse=True)
               for point in product(*zip(*bounds_mm, strict=True))]
    base = mesh.baseCellMm

    def cell_index(value: float) -> float:
        index = value / base
        nearest = round(index)
        return nearest if abs(nearest - index) < 1e-9 else index

    low = [math.floor(cell_index(min(axis))) - 2 for axis in zip(*corners, strict=True)]
    high = [math.ceil(cell_index(max(axis))) + 2 for axis in zip(*corners, strict=True)]
    counts = [b - a for a, b in zip(low, high, strict=True)]
    local = ([x * base, y * base, z * base] for z in (low[2], high[2])
             for y in (low[1], high[1]) for x in (low[0], high[0]))
    vertices = [[coord + origin[i] for i, coord in enumerate(rotate(point))] for point in local]
    # OpenFOAM hexahedron vertex winding.
    return [vertices[i] for i in (0, 1, 3, 2, 4, 5, 7, 6)], counts
