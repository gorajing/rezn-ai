"""Asynchronous variant generation: placeholder in, finished (or failed) candidate out."""

from __future__ import annotations

import pytest

from rezn_ai.conductor import BatchConductor
from rezn_ai.models import BatchCreateRequest, CreativeBrief


def _conductor(store, engine, tmp_path) -> BatchConductor:
    return BatchConductor(store=store, engine=engine, artifacts_root=tmp_path)


def _start(cond: BatchConductor, count: int = 2):
    return cond.start_batch(
        BatchCreateRequest(brief=CreativeBrief(prompt="deep rolling techno", candidate_count=count))
    )


def test_post_returns_a_placeholder_then_background_renders_it(client):
    res = client.post("/api/batches", json={"brief": {"prompt": "techno", "candidate_count": 2}})
    batch = client.get(f"/api/batches/{res.json()['batch_id']}").json()
    parent_id = batch["candidates"][0]["candidate_id"]

    child = client.post(f"/api/candidates/{parent_id}/variant", json={"note": "more energy"}).json()
    assert child["status"] == "generating"
    assert child["audio_url"] is None  # the request itself renders nothing

    # TestClient runs background tasks before post() returns.
    done = client.get(f"/api/candidates/{child['candidate_id']}").json()
    assert done["status"] == "generated"
    assert done["parent_candidate_id"] == parent_id
    assert client.get(f"/api/candidates/{child['candidate_id']}/audio").status_code == 200
    # The placeholder was replaced, not joined by a second candidate.
    refreshed = client.get(f"/api/batches/{batch['batch_id']}").json()
    assert len(refreshed["candidates"]) == 3
    assert refreshed["status"] == "ranked"


def test_async_variant_uses_the_sync_salt(redis_store, fast_engine, tmp_path):
    cond = _conductor(redis_store, fast_engine, tmp_path)
    parent_id = _start(cond).candidates[0].candidate_id
    pending = cond.begin_variant(parent_id)
    salt = pending.seed
    cond.generate_variant(pending.candidate_id)
    done = redis_store.get_candidate(pending.candidate_id)
    assert salt == 2  # same salt the sync path uses: the batch size when requested
    jitter = done.scores["composer_plan"]["seed_jitter"]
    assert done.seed == redis_store.get_candidate(parent_id).seed + 100003 + salt + jitter


def test_back_to_back_variants_differ(redis_store, fast_engine, tmp_path):
    cond = _conductor(redis_store, fast_engine, tmp_path)
    parent_id = _start(cond).candidates[0].candidate_id
    a, b = cond.begin_variant(parent_id), cond.begin_variant(parent_id)
    cond.generate_variant(a.candidate_id)
    cond.generate_variant(b.candidate_id)
    assert redis_store.get_candidate(a.candidate_id).seed != redis_store.get_candidate(b.candidate_id).seed


def test_failed_render_is_recorded_on_the_placeholder(redis_store, fast_engine, tmp_path, monkeypatch):
    cond = _conductor(redis_store, fast_engine, tmp_path)
    batch = _start(cond)
    pending = cond.begin_variant(batch.candidates[0].candidate_id)

    def boom(*_a, **_k):
        raise RuntimeError("synthesis blew up")

    monkeypatch.setattr(fast_engine, "generate_variant", boom)
    cond.generate_variant(pending.candidate_id)  # must not raise

    after = redis_store.get_batch(batch.batch_id)
    assert redis_store.get_candidate(pending.candidate_id).status == "failed"
    assert after.status == "ranked"  # the rest of the batch is unaffected
    assert any(e.type == "candidate.variant_failed" for e in after.events)


def test_generate_variant_survives_an_expired_placeholder(redis_store, fast_engine, tmp_path):
    _conductor(redis_store, fast_engine, tmp_path).generate_variant("cand_gone")  # must not raise


@pytest.mark.parametrize("status", ["generating", "failed"])
def test_a_placeholder_cannot_be_curated(client, status):
    from rezn_ai.api import main

    res = client.post("/api/batches", json={"brief": {"prompt": "techno", "candidate_count": 1}})
    batch_id = res.json()["batch_id"]
    parent_id = client.get(f"/api/batches/{batch_id}").json()["candidates"][0]["candidate_id"]
    child = main.conductor.begin_variant(parent_id)
    child.status = status
    main.store.save_candidate(child)
    cid = child.candidate_id

    assert client.post(f"/api/candidates/{cid}/approve").status_code == 400
    assert client.post(f"/api/candidates/{cid}/reject", json={"note": ""}).status_code == 400
    assert client.post(f"/api/candidates/{cid}/variant", json={"note": ""}).status_code == 400
    final = client.post(f"/api/batches/{batch_id}/select-final", json={"candidate_id": cid})
    assert final.status_code == 400
    assert client.get(f"/api/candidates/{cid}").json()["status"] == status


def test_refine_ignores_placeholders(redis_store, fast_engine, tmp_path):
    cond = _conductor(redis_store, fast_engine, tmp_path)
    batch = _start(cond)
    pending = cond.begin_variant(batch.candidates[0].candidate_id)
    child = cond.refine_batch(batch.batch_id, candidate_count=4)
    assert len(child.candidates) == 4
    assert pending.candidate_id not in {c.parent_candidate_id for c in child.candidates}
