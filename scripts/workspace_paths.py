"""Local tooling output paths; application data remains in its existing location."""

from __future__ import annotations

import hashlib
import os
from pathlib import Path


def local_workspace(project_root: Path | None = None) -> Path:
    source = (project_root or Path(__file__).resolve().parents[1]).resolve()
    identity = source.as_posix().lower() if os.name == "nt" else source.as_posix()
    key = hashlib.sha256(identity.encode()).hexdigest()[:12]
    default = (
        Path(os.environ.get("LOCALAPPDATA", str(Path.home() / "AppData/Local")))
        if os.name == "nt"
        else Path(os.environ.get("XDG_CACHE_HOME", str(Path.home() / ".cache")))
    )
    cache = Path(os.environ.get("RENOVATION_FIT_CACHE_HOME", str(default / "RenovationFit"))).expanduser().resolve()
    if cache == source or source in cache.parents:
        raise ValueError("RENOVATION_FIT_CACHE_HOME must be outside the source checkout")
    return cache / "workspaces" / key


def external_output(path: Path) -> Path:
    """Reject tool output that would put generated data back into source."""
    source = Path(__file__).resolve().parents[1]
    result = path.expanduser().resolve()
    if result == source or source in result.parents:
        raise ValueError("Generated output must be outside source; use the local workspace artifacts directory")
    return result
