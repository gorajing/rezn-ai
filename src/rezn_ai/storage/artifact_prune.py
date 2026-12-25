"""Age-based pruning of rendered batch artifacts (WAV / MIDI / arrangement JSON).

Batch records expire from Redis, but their files on the artifact volume do not, so the
volume grows without bound. This removes a batch's directory only when both hold: nothing
in it changed for the TTL, and the store no longer knows the batch. A batch that is still
reachable keeps its audio, however old the files are.
"""

from __future__ import annotations

import logging
import os
import shutil
import time
from pathlib import Path
from typing import Any

logger = logging.getLogger(__name__)


def artifact_ttl_from_env() -> int:
    """``REZN_ARTIFACT_TTL_SECONDS``; 0 (the default) or an invalid value disables pruning."""
    try:
        return max(0, int(os.getenv("REZN_ARTIFACT_TTL_SECONDS", "0")))
    except ValueError:
        return 0


def _last_modified(directory: Path) -> float:
    return max(p.stat().st_mtime for p in (directory, *directory.rglob("*")))


def prune_batch_artifacts(
    artifacts_root: Path, store: Any, ttl_seconds: int, *, now: float | None = None
) -> list[str]:
    """Delete expired ``batches/batch_*`` directories and return their batch ids.

    Never raises: a directory that cannot be checked or removed is logged and kept.
    """
    if ttl_seconds <= 0:
        return []
    cutoff = (time.time() if now is None else now) - ttl_seconds
    pruned: list[str] = []
    for directory in sorted((Path(artifacts_root) / "batches").glob("batch_*")):
        try:
            if directory.is_symlink() or not directory.is_dir() or _last_modified(directory) > cutoff:
                continue
            try:
                store.get_batch(directory.name)
                continue  # still reachable through the API
            except KeyError:
                pass
            shutil.rmtree(directory)
            pruned.append(directory.name)
        except Exception:  # noqa: BLE001 - housekeeping must not break generation
            logger.warning("Could not prune artifacts in %s", directory, exc_info=True)
    if pruned:
        logger.info("Pruned artifacts of %d expired batch(es)", len(pruned))
    return pruned
