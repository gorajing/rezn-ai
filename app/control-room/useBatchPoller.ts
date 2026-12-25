"use client";

import { useEffect, useRef } from "react";
import { api, ApiError, type ApiBatch } from "../lib/api";

export const POLL_INTERVAL_MS = 2000;
// Longest wait without any visible progress. A slow live batch emits a candidate or an
// event well within this, so silence for this long means the worker is gone.
export const POLL_STALL_MS = 5 * 60_000;

export type PollStop = "expired" | "stalled";

type Options = {
  batchId: string | null; // null = nothing to wait for
  onBatch: (batch: ApiBatch) => void;
  onStop: (reason: PollStop) => void;
};

// What a poll can see change. Equal fingerprints mean no progress.
function fingerprint(batch: ApiBatch): string {
  return [batch.status, batch.events.length, ...batch.candidates.map((c) => `${c.candidate_id}:${c.status}`)].join("|");
}

// Polls a batch while `batchId` is set. Transient errors are retried; a 404 (the batch
// expired) or a long silence stops the poll and reports why, so the UI never waits forever.
export function useBatchPoller({ batchId, onBatch, onStop }: Options) {
  const handlers = useRef({ onBatch, onStop });
  useEffect(() => {
    handlers.current = { onBatch, onStop };
  }, [onBatch, onStop]);

  useEffect(() => {
    if (!batchId) return;
    let active = true;
    let inFlight = false;
    let lastSeen = "";
    let lastProgress = Date.now();

    const stop = (reason: PollStop) => {
      active = false;
      clearInterval(timer);
      handlers.current.onStop(reason);
    };

    const poll = async () => {
      if (Date.now() - lastProgress >= POLL_STALL_MS) return stop("stalled");
      if (inFlight) return;
      inFlight = true;
      try {
        const batch = await api.getBatch(batchId);
        if (!active) return;
        const seen = fingerprint(batch);
        if (seen !== lastSeen) {
          lastSeen = seen;
          lastProgress = Date.now();
        }
        handlers.current.onBatch(batch);
      } catch (err) {
        if (active && err instanceof ApiError && err.status === 404) stop("expired");
      } finally {
        inFlight = false;
      }
    };

    const timer = setInterval(poll, POLL_INTERVAL_MS);
    void poll();
    return () => {
      active = false;
      clearInterval(timer);
    };
  }, [batchId]);
}
