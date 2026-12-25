import type { ApiBatch, ApiCandidate, DoctorResponse } from "../../lib/api";

export function apiCandidate(id: string, over: Partial<ApiCandidate> = {}): ApiCandidate {
  return {
    candidate_id: id,
    batch_id: "batch_1",
    strategy: "groove_architect",
    seed: 1,
    key: "F#",
    mode: "minor",
    tempo: 128,
    status: "generated",
    technical_score: 0.8,
    audio_url: `/artifacts/${id}.wav`,
    ...over,
  } as ApiCandidate;
}

export function apiBatch(id: string, over: Partial<ApiBatch> = {}): ApiBatch {
  return {
    batch_id: id,
    brief: { prompt: "deep techno" },
    status: "ranked",
    candidates: [],
    events: [],
    ...over,
  } as ApiBatch;
}

export const doctor: DoctorResponse = { ok: true, checks: {}, notes: [] };
