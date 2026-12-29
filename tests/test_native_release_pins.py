from pathlib import Path

import pytest

from backend.model_controls import _CONTROL_HASHES
from deploy import native_controls_release as release


def test_native_dependency_drift_rejected_before_service_queries(tmp_path, monkeypatch):
    dependency = tmp_path / 'dependency.py'
    dependency.write_text('changed')
    monkeypatch.setattr(release, 'NATIVE_DEPENDENCIES', {dependency: '0' * 64}, raising=False)
    monkeypatch.setattr(release, 'PRE_V108_NATIVE_DEPENDENCIES', {dependency: '0' * 64})
    probe = object.__new__(release.NativeProbe)
    probe.config = tmp_path / 'config'
    probe.config.write_bytes(b'{}')
    probe.config_bytes = b'{}'
    probe.run = lambda *a, **k: pytest.fail('Dependency drift must fail before service queries')
    with pytest.raises(RuntimeError, match='native dependency'):
        probe.attest(tmp_path, legacy=True)


def test_every_patched_listener_module_is_an_attested_dependency():
    import json
    root = Path(__file__).resolve().parents[1]
    core = Path('/usr/local/lib/hermes-agent')
    pinned = {**release.NATIVE_DEPENDENCIES, release.NATIVE_API: release.INSTALLED_API}
    for name, record in json.loads((root / 'patches/native-compat-baseline.json').read_text()).items():
        assert pinned.get(core / name) == record['staged_sha256'], name


def test_candidate_native_hashes_match_production_approval_set():
    assert release.approved_controls(Path(__file__).resolve().parents[1]) == _CONTROL_HASHES
