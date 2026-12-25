"""FastAPI entrypoint for the rezn-ai music generator.

One brief fans out into ranked candidates; the operator approves / rejects /
requests variants / selects a final. State lives in Redis (Redis Cloud in
production). Preview audio is served from the /artifacts mount.
"""

from __future__ import annotations

import json
import logging
import os
from dataclasses import asdict
from pathlib import Path
from typing import Any

from fastapi import BackgroundTasks, FastAPI, HTTPException, Request
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse, Response
from fastapi.staticfiles import StaticFiles

from ..agents.llm_agents import inference_enabled
from ..agents.roster import orchestration_summary
from ..config import is_truthy, production_mode, redis_required, validate_deployment
from ..conductor import BatchConductor
from ..generation.rezn_engine import ReznGeneratorEngine
from ..memory.taste import build_taste_memory
from ..music.midi import combined_midi_bytes
from ..models import (
    Batch,
    BatchCreateRequest,
    BatchEvent,
    Candidate,
    CreativeBrief,
    DoctorResponse,
    FeedbackRequest,
    RefineRequest,
    SelectFinalRequest,
)
from ..storage.artifact_prune import artifact_ttl_from_env, prune_batch_artifacts
from ..storage.memory_store import InMemoryStore
from ..tracing.weave_client import default_project_name, initialize_weave

logger = logging.getLogger(__name__)

# src/rezn_ai/api/main.py -> parents: [0]=api, [1]=rezn_ai, [2]=src, [3]=repo root
REPO_ROOT = Path(__file__).resolve().parents[3]
ARTIFACTS_ROOT = REPO_ROOT / "artifacts"
ARTIFACTS_ROOT.mkdir(parents=True, exist_ok=True)


def _build_store() -> InMemoryStore | Any:
    """
    Connect to Redis (Redis Cloud or compose-local). In production there is no
    in-memory fallback — set ``REDIS_REQUIRED=true`` or ``REZN_PRODUCTION=true``.

    - ``REDIS_URL`` / ``REDIS_HOST`` etc. select the target (see redis_url_from_env).
    - ``REZN_DISABLE_REDIS=true`` skips Redis entirely (test suite only).
    """
    if is_truthy(os.getenv("REZN_DISABLE_REDIS")):
        if redis_required():
            raise RuntimeError(
                "REZN_DISABLE_REDIS is test-only and cannot be combined with "
                "REDIS_REQUIRED or REZN_PRODUCTION."
            )
        logger.info("REZN_DISABLE_REDIS set — using InMemoryStore")
        return InMemoryStore()

    from ..storage.redis_store import RedisStore, redact_url, redis_url_from_env

    redis_url = redis_url_from_env()
    safe_url = redact_url(redis_url)
    required = redis_required()
    try:
        store = RedisStore(redis_url=redis_url)
        if store.ping():
            logger.info("Redis connected (%s)", safe_url)
            return store
        reason = f"Redis unreachable at {safe_url}"
    except Exception as exc:
        reason = f"Redis init failed at {safe_url}: {exc}"

    if required:
        raise RuntimeError(f"{reason} (REDIS_REQUIRED or REZN_PRODUCTION is set)")
    # Graceful degradation: Redis falls back to InMemoryStore unless required.
    logger.warning("%s — falling back to InMemoryStore (set REDIS_REQUIRED=true to fail fast)", reason)
    return InMemoryStore()


app = FastAPI(
    title="rezn-ai generator API",
    description="One brief → many ranked original candidates, curated by a human, refined from feedback.",
    version="0.2.0",
)

# Local dev origins plus any deployed frontend(s) via REZN_CORS_ORIGINS
# (comma-separated, e.g. "https://rezn.vercel.app").
_CORS_ORIGINS = [
    "http://localhost:3000",
    "http://127.0.0.1:3000",
    "http://localhost:5173",
    "http://127.0.0.1:5173",
    *[o.strip() for o in os.getenv("REZN_CORS_ORIGINS", "").split(",") if o.strip()],
]

app.add_middleware(
    CORSMiddleware,
    allow_origins=_CORS_ORIGINS,
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)

app.mount("/artifacts", StaticFiles(directory=ARTIFACTS_ROOT), name="artifacts")

def _build_engine() -> ReznGeneratorEngine:
    """Production generator engine (clean-room synth + discriminating scorer)."""
    return ReznGeneratorEngine()


# Initialize Weave so the conductor/engine @weave.op calls upload traces from the
# API process (not just the CLI). No-ops safely when WANDB_API_KEY is unset.
WEAVE_STATUS = initialize_weave()
logger.info("Weave init: %s (project=%s)", WEAVE_STATUS.reason, WEAVE_STATUS.project)

def _build_taste(store: Any) -> Any:
    """Select the taste-memory backend via ``build_taste_memory``.

    In production (``AGENT_MEMORY_REQUIRED=true``) this raises at startup unless the
    Redis Cloud Agent Memory service is configured and reachable — there is no silent
    local fallback. Tests force the local backend via ``REZN_DISABLE_REDIS``.
    """
    taste = build_taste_memory(store)
    logger.info("Taste memory backend: %s", taste.health().get("backend"))
    return taste


validate_deployment()
store = _build_store()
engine = _build_engine()
taste = _build_taste(store)
conductor = BatchConductor(store=store, engine=engine, artifacts_root=ARTIFACTS_ROOT, taste=taste)


# ── Rate limiting (per client IP) ─────────────────────────────────────────────
# The generation endpoints below spend LLM tokens, so they are throttled per IP to
# keep one caller (or a runaway loop) from burning the whole credit pool at once.
# Disabled for the hermetic test suite (REZN_DISABLE_REDIS) and via
# REZN_RATE_LIMIT_DISABLED=true; the per-minute/per-day budgets are env-tunable.


def _int_env(name: str, default: int) -> int:
    try:
        return int(os.getenv(name, str(default)))
    except ValueError:
        return default


_RATE_PER_MIN = _int_env("REZN_RATE_LIMIT_PER_MIN", 5)
_RATE_PER_DAY = _int_env("REZN_RATE_LIMIT_PER_DAY", 50)


def _rate_limit_enabled() -> bool:
    if is_truthy(os.getenv("REZN_DISABLE_REDIS")):
        return False  # hermetic tests run on InMemoryStore — never throttle the suite
    return not is_truthy(os.getenv("REZN_RATE_LIMIT_DISABLED"))


def _client_ip(request: Request) -> str:
    """The client IP the limiter keys on, taken only from a source the client cannot set.

    ``X-Forwarded-For`` is never read: a caller can send its own and get a fresh budget
    per request. Railway's edge overwrites ``X-Real-IP``, so that header is used there.
    On any other proxy, name the header it overwrites in ``REZN_CLIENT_IP_HEADER``.
    Otherwise the socket peer is used, which behind an undeclared proxy makes every
    caller share one budget — too strict rather than bypassable.
    """
    header = os.getenv("REZN_CLIENT_IP_HEADER", "").strip()
    if not header and os.getenv("RAILWAY_ENVIRONMENT_ID"):
        header = "x-real-ip"
    if header:
        value = request.headers.get(header, "").strip()
        if value:
            return value
    return request.client.host if request.client else "unknown"


def _enforce_rate_limit(request: Request, scope: str) -> None:
    """Raise 429 when the caller exceeds the per-minute or per-day budget for an
    LLM-spending ``scope``, keyed on client IP. No-op when rate limiting is off."""
    if not _rate_limit_enabled():
        return
    ip = _client_ip(request)
    for limit, window, label in ((_RATE_PER_MIN, 60, "min"), (_RATE_PER_DAY, 86_400, "day")):
        if limit <= 0:
            continue
        allowed, retry_after = store.rate_limit(f"{scope}:{label}:{ip}", limit, window)
        if not allowed:
            raise HTTPException(
                status_code=429,
                detail=f"Rate limit exceeded ({limit} per {label}). Try again in {retry_after}s.",
                headers={"Retry-After": str(retry_after)},
            )


def _prune_artifacts() -> None:
    """Reclaim disk from expired batches. Off unless REZN_ARTIFACT_TTL_SECONDS is set;
    runs after a generation so it never delays a request."""
    prune_batch_artifacts(conductor.artifacts_root, store, artifact_ttl_from_env())


# ── Health & doctor ─────────────────────────────────────────────────────────

@app.get("/health")
def health() -> dict[str, str]:
    """Readiness for the platform healthcheck: 503 when a required Redis is down, since
    no batch can be read or written without it. The full report is /api/doctor."""
    if redis_required() and not store.ping():
        raise HTTPException(status_code=503, detail="Redis is required but unreachable")
    return {"status": "ok", "weave_project": default_project_name()}


@app.get("/api/doctor", response_model=DoctorResponse)
def doctor() -> DoctorResponse:
    redis_status = store.doctor_status()
    redis_ok = redis_status.get("redis_ping", False)
    taste_health = conductor.taste.health()
    taste_backend = taste_health.get("backend")
    agent_memory_live = taste_backend == "agent_memory" and bool(taste_health.get("reachable"))
    inference_live = inference_enabled()
    prod = production_mode()
    checks = {
        "weave_import": True,
        "weave_project": bool(os.getenv("WEAVE_PROJECT") or os.getenv("WANDB_PROJECT")),
        "weave_tracing": WEAVE_STATUS.initialized,  # API actions upload traces to W&B
        "wandb_key": bool(os.getenv("WANDB_API_KEY")),
        "openai_key": bool(os.getenv("OPENAI_API_KEY")),
        "generator_engine": True,
        "production_mode": prod,
        "live_inference": inference_live,
        "artifacts_writable": os.access(ARTIFACTS_ROOT, os.W_OK),
        "redis": redis_ok,
        "redis_sorted_set": redis_status.get("sorted_set_accessible", False),
        "redis_streams": redis_status.get("streams_accessible", False),
        "redis_hashes": redis_status.get("hashes_accessible", False),
        "agent_memory": agent_memory_live,
        "multi_agent_orchestration": True,
    }
    core_ok = checks["weave_import"] and checks["generator_engine"] and checks["artifacts_writable"]
    notes = [
        "Production posture: " + ("on (REZN_PRODUCTION=true — no local fallbacks)."
                                  if prod else
                                  "off — set REZN_PRODUCTION=true for deploy/live use."),
        "Generator runs fully offline — every note is from documented math, no samples, no DAW.",
        "Redis: " + ("ranked candidates, batch events, and per-candidate state are live."
                     if redis_ok else
                     ("not connected — startup should have failed (REDIS_REQUIRED/REZN_PRODUCTION)."
                      if redis_required() else
                      "not connected — set REDIS_URL + REDIS_REQUIRED=true.")),
        "Weave tracing: " + (f"on — uploading traces to {WEAVE_STATUS.project}."
                             if checks["weave_tracing"] else
                             "off — set WANDB_API_KEY to upload traces to W&B Weave."),
        "Live inference: " + ("on — critic/composer agents call W&B Inference."
                              if inference_live else
                              "off — set REZN_ENABLE_INFERENCE=1 (required when REZN_PRODUCTION=true)."),
        f"Taste memory backend: {taste_backend} "
        + ("(Redis Cloud Agent Memory, reachable)." if agent_memory_live else
           "— configure AGENT_MEMORY_URL, AGENT_MEMORY_STORE_ID, AGENT_MEMORY_API_KEY "
           "(required when AGENT_MEMORY_REQUIRED or REZN_PRODUCTION is set)."),
    ]
    return DoctorResponse(ok=core_ok, checks=checks, notes=notes, orchestration=orchestration_summary())


# ── Batches ─────────────────────────────────────────────────────────────────

@app.post("/api/batches", response_model=Batch)
def create_batch(
    request: BatchCreateRequest, http_request: Request, background: BackgroundTasks
) -> Batch:
    _enforce_rate_limit(http_request, "batches")
    try:
        batch = conductor.begin_batch(request)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    # Generate asynchronously: a slow synchronous generation outlasts the browser
    # connection. The request returns a 'running' batch immediately; the UI polls it.
    background.add_task(conductor.generate_batch, request, batch.batch_id)
    background.add_task(_prune_artifacts)
    return batch


@app.get("/api/batches/{batch_id}", response_model=Batch)
def get_batch(batch_id: str) -> Batch:
    try:
        return store.get_batch(batch_id)
    except KeyError as exc:
        raise HTTPException(status_code=404, detail="Batch not found") from exc


@app.get("/api/batches/{batch_id}/events", response_model=list[BatchEvent])
def get_batch_events(batch_id: str) -> list[BatchEvent]:
    try:
        return store.get_batch(batch_id).events
    except KeyError as exc:
        raise HTTPException(status_code=404, detail="Batch not found") from exc


@app.post("/api/batches/{batch_id}/refine", response_model=Batch)
def refine_batch(
    batch_id: str, http_request: Request, background: BackgroundTasks, request: RefineRequest | None = None
) -> Batch:
    """Generate a child batch from this batch's approve/reject feedback — asynchronously,
    like POST /api/batches: returns a 'running' child immediately and generates in the
    background (a synchronous refine outlasts the browser connection). The UI polls it."""
    _enforce_rate_limit(http_request, "refine")
    count = request.candidate_count if request else None
    try:
        child = conductor.begin_refine(batch_id, candidate_count=count)
    except KeyError as exc:
        raise HTTPException(status_code=404, detail="Batch not found") from exc
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    background.add_task(conductor.generate_refine, batch_id, child.batch_id, count)
    return child


@app.post("/api/batches/{batch_id}/select-final", response_model=Batch)
def select_final(batch_id: str, request: SelectFinalRequest) -> Batch:
    try:
        return conductor.select_final(batch_id, request.candidate_id)
    except KeyError as exc:
        raise HTTPException(status_code=404, detail="Batch or candidate not found") from exc
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


# ── Candidates ──────────────────────────────────────────────────────────────

@app.get("/api/candidates/{candidate_id}", response_model=Candidate)
def get_candidate(candidate_id: str) -> Candidate:
    try:
        return store.get_candidate(candidate_id)
    except KeyError as exc:
        raise HTTPException(status_code=404, detail="Candidate not found") from exc


@app.post("/api/candidates/{candidate_id}/approve", response_model=Candidate)
def approve_candidate(candidate_id: str) -> Candidate:
    try:
        return conductor.approve_candidate(candidate_id)
    except KeyError as exc:
        raise HTTPException(status_code=404, detail="Candidate not found") from exc
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@app.post("/api/candidates/{candidate_id}/reject", response_model=Candidate)
def reject_candidate(candidate_id: str, request: FeedbackRequest) -> Candidate:
    try:
        return conductor.reject_candidate(candidate_id, request.note)
    except KeyError as exc:
        raise HTTPException(status_code=404, detail="Candidate not found") from exc
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@app.post("/api/candidates/{candidate_id}/variant", response_model=Candidate)
def request_variant(
    candidate_id: str, request: FeedbackRequest, http_request: Request, background: BackgroundTasks
) -> Candidate:
    """Request a variant — asynchronously, like POST /api/batches: returns a 'generating'
    placeholder that joins the batch, and renders in the background. The UI polls the batch."""
    _enforce_rate_limit(http_request, "variant")
    try:
        child = conductor.begin_variant(candidate_id, request.note)
    except KeyError as exc:
        raise HTTPException(status_code=404, detail="Candidate not found") from exc
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    background.add_task(conductor.generate_variant, child.candidate_id, request.note)
    return child


# ── Per-candidate downloads (WAV + combined multitrack MIDI) ──────────────────


def _get_candidate_or_404(candidate_id: str) -> Candidate:
    try:
        return store.get_candidate(candidate_id)
    except KeyError as exc:
        raise HTTPException(status_code=404, detail="Candidate not found") from exc


def _artifact_path(url: str | None) -> Path | None:
    """Resolve an ``/artifacts/...`` URL to a disk path under the conductor's artifacts
    root, guarding against path traversal. Returns None when the URL is invalid."""
    prefix = "/artifacts/"
    if not url or not url.startswith(prefix):
        return None
    root = conductor.artifacts_root.resolve()
    path = (root / url[len(prefix):]).resolve()
    if path != root and root not in path.parents:
        return None
    return path


@app.get("/api/candidates/{candidate_id}/audio")
def download_audio(candidate_id: str) -> FileResponse:
    """Download the candidate's preview WAV as an attachment (so it saves rather than
    plays — the browser ignores the <a download> attribute cross-origin)."""
    candidate = _get_candidate_or_404(candidate_id)
    path = _artifact_path(candidate.audio_url)
    if path is None or not path.is_file():
        raise HTTPException(status_code=404, detail="Audio not found")
    return FileResponse(path, media_type="audio/wav", filename=f"{candidate_id}.wav")


@app.get("/api/candidates/{candidate_id}/midi")
def download_midi(candidate_id: str) -> Response:
    """Download the candidate as one DAW-ready multitrack .mid, re-exported from its
    stored arrangement (every part a named track in a single file)."""
    candidate = _get_candidate_or_404(candidate_id)
    path = _artifact_path(candidate.arrangement_url)
    if path is None or not path.is_file():
        raise HTTPException(status_code=404, detail="Arrangement not found")
    arrangement = json.loads(path.read_text())
    return Response(
        content=combined_midi_bytes(arrangement),
        media_type="audio/midi",
        headers={"Content-Disposition": f'attachment; filename="{candidate_id}.mid"'},
    )


@app.get("/api/candidates/{candidate_id}/midi/{part}")
def download_midi_stem(candidate_id: str, part: str) -> FileResponse:
    """Download one MIDI stem (e.g. bass/drums/harmony/lead/texture) as an attachment,
    for pulling a single part into a DAW. The combined multitrack file is /midi."""
    candidate = _get_candidate_or_404(candidate_id)
    path = _artifact_path((candidate.midi_urls or {}).get(part))
    if path is None or not path.is_file():
        raise HTTPException(status_code=404, detail="MIDI stem not found")
    return FileResponse(path, media_type="audio/midi", filename=f"{candidate_id}-{part}.mid")


# ── Refinement memory ───────────────────────────────────────────────────────

@app.get("/api/lessons")
def list_lessons(limit: int = 5) -> list[dict]:
    """Top-N refinement lessons ranked by improvement_delta (ZREVRANGE)."""
    return [lesson.model_dump() for lesson in store.recall_top_lessons(limit)]


# ── Producer taste memory (Redis Agent Memory) ───────────────────────────────

@app.get("/api/taste")
def taste_profile(limit: int = 5, prompt: str = "dark melodic electronic") -> dict:
    """The producer's taste profile: active backend + semantically recalled facts.

    ``facts`` come from the taste backend (Agent Memory semantic search, or local
    lesson recall). ``lessons`` are the legacy Redis sorted-set audit trail.
    """
    brief = CreativeBrief(prompt=prompt, key="F#", mode="minor", tempo=128.0)
    recall = conductor.taste.recall_taste(producer_id=conductor.producer_id, brief=brief, limit=limit)
    return {
        "backend": conductor.taste.health(),
        "facts": [asdict(fact) for fact in recall.facts],
        "bias_preview": asdict(recall.bias),
        "lessons": [lesson.model_dump() for lesson in store.recall_top_lessons(limit)],
    }


@app.get("/api/taste/recall")
def taste_recall(
    prompt: str,
    key: str = "F#",
    mode: str = "minor",
    tempo: float = 128.0,
    limit: int = 5,
) -> dict:
    """Preview the taste recall + derived planning bias a brief would receive.

    This is exactly what ``start_batch`` applies before generating, exposed for
    the UI/demo so you can see *why* a fresh batch leans the way it does.
    """
    brief = CreativeBrief(prompt=prompt, key=key, mode=mode, tempo=tempo)
    recall = conductor.taste.recall_taste(producer_id=conductor.producer_id, brief=brief, limit=limit)
    return {
        "facts": [asdict(fact) for fact in recall.facts],
        "bias": asdict(recall.bias),
    }
