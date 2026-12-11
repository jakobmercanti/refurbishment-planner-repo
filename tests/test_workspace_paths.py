from pathlib import Path

import pytest

from scripts.workspace_paths import external_output, local_workspace


def test_workspace_paths_are_stable_and_outside_source(tmp_path, monkeypatch):
    source = tmp_path / "source with spaces"
    source.mkdir()
    monkeypatch.setenv("RENOVATION_FIT_CACHE_HOME", str(tmp_path / "cache"))
    first = local_workspace(source)
    assert first == local_workspace(source)
    assert source not in first.parents
    other = tmp_path / "other"
    other.mkdir()
    assert local_workspace(other) != first


def test_in_source_cache_override_is_rejected(tmp_path, monkeypatch):
    monkeypatch.setenv("RENOVATION_FIT_CACHE_HOME", str(tmp_path / "cache"))
    with pytest.raises(ValueError, match="outside"):
        local_workspace(tmp_path)


def test_audit_outputs_cannot_be_written_into_source(tmp_path):
    source = Path(__file__).resolve().parents[1]
    with pytest.raises(ValueError, match="outside source"):
        external_output(source / ".local-logs" / "audit")
    assert external_output(tmp_path / "audit") == (tmp_path / "audit").resolve()
