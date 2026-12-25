from __future__ import annotations

import os

import pytest

from rezn_ai.models import Batch, CreativeBrief
from rezn_ai.storage.artifact_prune import artifact_ttl_from_env, prune_batch_artifacts
from rezn_ai.storage.memory_store import InMemoryStore

NOW = 1_000_000.0
TTL = 100


def _batch_dir(root, name, age):
    wav = root / "batches" / name / "cand_1" / "renders" / "preview.wav"
    wav.parent.mkdir(parents=True)
    wav.write_bytes(b"x")
    batch = root / "batches" / name
    for p in (batch, *batch.rglob("*")):
        os.utime(p, (NOW - age, NOW - age))
    return batch


def test_prunes_only_expired_batches_the_store_forgot(tmp_path):
    store = InMemoryStore()
    store.save_batch(Batch(batch_id="batch_known", brief=CreativeBrief(prompt="x")))
    old = _batch_dir(tmp_path, "batch_old", TTL + 1)
    fresh = _batch_dir(tmp_path, "batch_fresh", TTL - 1)
    known = _batch_dir(tmp_path, "batch_known", TTL * 10)
    other = _batch_dir(tmp_path, "my-exports", TTL * 10)

    assert prune_batch_artifacts(tmp_path, store, TTL, now=NOW) == ["batch_old"]
    assert not old.exists()
    assert fresh.exists() and known.exists() and other.exists()


def test_a_recent_file_keeps_an_old_batch(tmp_path):
    batch = _batch_dir(tmp_path, "batch_a", TTL * 10)
    os.utime(batch / "cand_1" / "renders" / "preview.wav", (NOW, NOW))
    assert prune_batch_artifacts(tmp_path, InMemoryStore(), TTL, now=NOW) == []


def test_store_outage_prunes_nothing(tmp_path):
    class DownStore:
        def get_batch(self, _):
            raise ConnectionError("redis down")

    batch = _batch_dir(tmp_path, "batch_a", TTL * 10)
    assert prune_batch_artifacts(tmp_path, DownStore(), TTL, now=NOW) == []
    assert batch.exists()


@pytest.mark.parametrize("value", [None, "0", "-5", "nope"])
def test_disabled_by_default_and_for_bad_values(tmp_path, monkeypatch, value):
    monkeypatch.delenv("REZN_ARTIFACT_TTL_SECONDS", raising=False)
    if value is not None:
        monkeypatch.setenv("REZN_ARTIFACT_TTL_SECONDS", value)
    batch = _batch_dir(tmp_path, "batch_a", TTL * 10)
    assert prune_batch_artifacts(tmp_path, InMemoryStore(), artifact_ttl_from_env(), now=NOW) == []
    assert batch.exists()
