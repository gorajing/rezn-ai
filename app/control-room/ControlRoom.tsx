"use client";

// REZN Music Control Room — wired to the live FastAPI backend (src/rezn_ai/api).
// Every handler calls a real endpoint: generate (POST /api/batches), curate
// (approve/reject/variant), refine the whole batch from feedback
// (POST /api/batches/{id}/refine), and select-final. Preview audio + Weave trace
// links come straight from the API. Set NEXT_PUBLIC_API_URL to point at the API.

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type {
  ActivityEvent,
  AgentAction,
  AgentLane,
  BatchStatus,
  Candidate,
  ChatMessage,
  CopilotContext,
  EventLevel,
  ServiceStatus,
} from "./types";
import { DEFAULT_BRIEF, INITIAL_EVENTS, INITIAL_MESSAGES, uid, type ExamplePrompt } from "./ui-defaults";
import { api, API_BASE, agentLanesFromEvents, rankCandidates, toUiCandidate, type ApiBatch, type ApiEvent } from "../lib/api";
import { TopBar } from "./components/TopBar";
import { ChatPanel } from "./components/ChatPanel";
import { CandidateBoard, type ActiveBrief } from "./components/CandidateBoard";
import { SystemStatus } from "./components/SystemStatus";
import { AgentRoom } from "./components/AgentRoom";
import { ActivityFeed } from "./components/ActivityFeed";
import { MobileTabs, type MobileView } from "./components/MobileTabs";
import { useBatchPoller, type PollStop } from "./useBatchPoller";
import { CopilotBridge, type CopilotActionsApi } from "./CopilotBridge";

// The CopilotKit AI chat is off unless explicitly enabled: it needs a chat-capable
// LLM (W&B Inference rejects its calls; OpenAI must be funded). Gating the provider
// (layout.tsx) and this bridge stops the runtime retry-storm. Brief submission and
// curation are independent of CopilotKit, so they keep working.
const CHAT_ENABLED = process.env.NEXT_PUBLIC_ENABLE_CHAT === "true";

const DEFAULT_SERVICES: ServiceStatus[] = [
  { id: "engine", label: "REZN Engine", state: "warn", detail: "Checking…" },
  { id: "redis", label: "Redis", state: "warn", detail: "Checking…" },
  { id: "weave", label: "Weave", state: "warn", detail: "Checking…" },
  { id: "inference", label: "W&B Inference", state: "warn", detail: "Checking…" },
];

const LEVEL_BY_TYPE: Record<string, EventLevel> = {
  "batch.started": "info",
  "taste.recalled": "agent",
  "taste.remembered": "info",
  "weave.feedback": "info",
  "reflection": "agent",
  "candidate.generated": "score",
  "batch.ranked": "success",
  "candidate.approved": "success",
  "candidate.rejected": "warn",
  "candidate.variant": "success",
  "candidate.variant_failed": "warn",
  "batch.failed": "warn",
  "batch.final_selected": "success",
  "refine.started": "agent",
  "refine.improved": "success",
  "refine.plateau": "warn",
  "refine.completed": "success",
};

export function ControlRoom() {
  const [messages, setMessages] = useState<ChatMessage[]>(INITIAL_MESSAGES);
  const [events, setEvents] = useState<ActivityEvent[]>(INITIAL_EVENTS);
  const [candidates, setCandidates] = useState<Candidate[]>([]);
  const [batchStatus, setBatchStatus] = useState<BatchStatus>("idle");
  const [batchId, setBatchId] = useState<string | null>(null);
  // The batch whose generation is being waited for. Separate from batchId, which is still
  // the previous batch until the API answers a generate or refine request.
  const [runningBatchId, setRunningBatchId] = useState<string | null>(null);
  const [mobileView, setMobileView] = useState<MobileView>("board");
  const [prompt, setPrompt] = useState<string | null>(null);
  const [activeBrief, setActiveBrief] = useState<ActiveBrief | null>(null);
  const [playingId, setPlayingId] = useState<string | null>(null);
  const [services, setServices] = useState<ServiceStatus[]>(DEFAULT_SERVICES);
  const [agentActions, setAgentActions] = useState<AgentAction[]>([]);
  const [agents, setAgents] = useState<AgentLane[]>([]);
  const variantRequests = useRef<Set<string>>(new Set()); // parents with a request in flight
  const variantDone = useRef<Map<string, (status?: "done" | "error") => void>>(new Map());
  const seenEvents = useRef<Set<string>>(new Set());

  const pushEvent = useCallback((level: EventLevel, message: string) => {
    setEvents((prev) => [...prev, { id: uid("evt"), level, message, ts: Date.now() }]);
  }, []);

  // Record a CopilotKit/agent action so the Copilot panel shows real activity.
  // Returns a finisher to mark it done (with real elapsed time).
  const trackAction = useCallback(
    (name: string, desc: string, source: AgentAction["source"]) => {
      const id = uid("act");
      const startedAt = Date.now();
      setAgentActions((prev) =>
        [{ id, name, desc, startedAt, status: "running" as const, source }, ...prev].slice(0, 8),
      );
      return (status: "done" | "error" = "done") =>
        setAgentActions((prev) =>
          prev.map((a) =>
            a.id === id ? { ...a, status, durationMs: Date.now() - startedAt } : a,
          ),
        );
    },
    [],
  );

  const say = useCallback((role: ChatMessage["role"], content: string) => {
    setMessages((prev) => [...prev, { id: uid("msg"), role, content, ts: Date.now() }]);
  }, []);

  const mergeServerEvents = useCallback((apiEvents: ApiEvent[]) => {
    const fresh = apiEvents.filter((e) => !seenEvents.current.has(e.id));
    if (fresh.length === 0) return;
    fresh.forEach((e) => seenEvents.current.add(e.id));
    setEvents((prev) => [
      ...prev,
      ...fresh.map((e) => ({
        id: e.id,
        level: LEVEL_BY_TYPE[e.type] ?? "info",
        message: e.message,
        ts: Date.parse(e.ts) || Date.now(),
      })),
    ]);
  }, []);

  const applyBatch = useCallback(
    (batch: ApiBatch) => {
      setBatchId(batch.batch_id);
      setCandidates(rankCandidates(batch.candidates));
      setAgents(agentLanesFromEvents(batch.events));
      mergeServerEvents(batch.events);
    },
    [mergeServerEvents],
  );

  // Live service status from /api/doctor.
  useEffect(() => {
    api
      .doctor()
      .then((d) => {
        const on = (k: string) => Boolean(d.checks[k]);
        setServices([
          { id: "engine", label: "REZN Engine", state: on("generator_engine") ? "ok" : "warn", detail: "Clean-room synthesis" },
          { id: "redis", label: "Redis", state: on("redis") ? "live" : "warn", detail: on("redis") ? "Live batch state" : "Not connected" },
          { id: "memory", label: "Agent Memory", state: on("agent_memory") ? "live" : "warn", detail: on("agent_memory") ? "Taste profile live" : "Not configured" },
          { id: "weave", label: "Weave", state: on("weave_tracing") ? "live" : "warn", detail: on("weave_tracing") ? "Tracing every step" : "Tracing off" },
          { id: "inference", label: "W&B Inference", state: on("live_inference") ? "ok" : "off", detail: on("live_inference") ? "Composer / critic agents" : "Inference off" },
        ]);
      })
      .catch(() => {
        setServices(DEFAULT_SERVICES.map((s) => ({ ...s, state: "off", detail: "API not reachable" })));
        pushEvent("warn", `API not reachable at ${API_BASE} — start the backend (uvicorn) on :8000`);
      });
  }, [pushEvent]);

  const findLabel = useCallback(
    (id: string) => candidates.find((c) => c.id === id)?.label ?? id,
    [candidates],
  );

  // ── Step 1 + 2: brief -> generate ───────────────────────────────────────────
  const handleSubmit = useCallback(
    async (
      text: string,
      source: AgentAction["source"] = "ui",
      controls?: { genre?: string; key: string; mode: "major" | "minor"; tempo: number },
    ) => {
      if (batchStatus === "generating") return;
      // A starter chip carries its key/mode/tempo; a free-text brief uses the
      // defaults. Either way the brief readout reflects what we send.
      const c = controls ?? { key: DEFAULT_BRIEF.key, mode: DEFAULT_BRIEF.mode, tempo: DEFAULT_BRIEF.tempo };
      setPrompt(text);
      setActiveBrief({ genre: controls?.genre, key: c.key, mode: c.mode, tempo: c.tempo });
      setBatchStatus("generating");
      setRunningBatchId(null);
      setMobileView("board");
      setCandidates([]);
      setAgents([]);
      setPlayingId(null);
      if (source === "ui") say("user", text);
      pushEvent("agent", `Spawning ${DEFAULT_BRIEF.candidateCount} composer agents…`);
      const intent = text.length > 40 ? `${text.slice(0, 40)}…` : text;
      const doneEmbed = trackAction("embedUserIntent", `Vectorized brief: ${intent}`, source);
      const doneGen = trackAction("generateBatch", `Synthesizing ${DEFAULT_BRIEF.candidateCount} tracks`, source);
      try {
        const batch = await api.startBatch({
          prompt: text,
          key: c.key,
          mode: c.mode,
          tempo: c.tempo,
          candidate_count: DEFAULT_BRIEF.candidateCount,
        });
        doneEmbed();
        doneGen();
        // The batch returns 'running' and generates asynchronously; register it so the
        // poller (below) applies candidates as they land and posts the summary when ranked.
        applyBatch(batch);
        setRunningBatchId(batch.batch_id);
      } catch (err) {
        doneEmbed("error");
        doneGen("error");
        setBatchStatus("idle");
        pushEvent("warn", `Generation failed: ${(err as Error).message}`);
        say("assistant", `I couldn't reach the generator API at ${API_BASE}. Is the backend running?`);
      }
    },
    [batchStatus, applyBatch, pushEvent, say, trackAction],
  );

  // ── Async generation: poll until the batch ranks and every variant has landed ─
  // The API generates in the background, so a fresh batch starts 'running' with no
  // candidates, and a fresh variant starts as a 'generating' placeholder in its batch.
  const variantPending = candidates.some((c) => c.status === "generating");
  const pollId = batchStatus === "generating" ? runningBatchId : variantPending ? batchId : null;

  const finishBatch = useCallback(
    (batch: ApiBatch) => {
      setBatchStatus("ranked");
      const top = rankCandidates(batch.candidates)[0];
      if (!top) return;
      setActiveBrief((b) => ({ genre: b?.genre, key: top.key, mode: top.mode, tempo: top.tempo }));
      const score = Math.round(top.score * 100);
      say(
        "assistant",
        batch.parent_batch_id
          ? `Refined batch ready — weighted toward what you approved. "${top.label}" now leads at ${score}.`
          : `Generated ${batch.candidates.length} candidates. "${top.label}" leads at ${score}. Listen and curate — approve, reject, or request a variant.`,
      );
    },
    [say],
  );

  const settleVariant = useCallback((id: string, status: "done" | "error") => {
    variantDone.current.get(id)?.(status);
    variantDone.current.delete(id);
  }, []);

  const handlePolledBatch = useCallback(
    (batch: ApiBatch) => {
      applyBatch(batch);
      for (const c of batch.candidates) {
        if (c.status !== "generating") settleVariant(c.candidate_id, c.status === "failed" ? "error" : "done");
      }
      if (batchStatus !== "generating") return; // only a variant was pending
      if (batch.status === "ranked" || batch.status === "completed") finishBatch(batch);
      else if (batch.status === "failed") {
        setBatchStatus("idle");
        pushEvent("warn", "Generation failed — please try again.");
        say("assistant", "Generation failed — please try again.");
      }
    },
    [applyBatch, batchStatus, finishBatch, pushEvent, say, settleVariant],
  );

  const handlePollStop = useCallback(
    (reason: PollStop) => {
      const why =
        reason === "expired"
          ? "This batch has expired on the server."
          : "The server stopped making progress on this.";
      for (const id of [...variantDone.current.keys()]) settleVariant(id, "error");
      setCandidates((prev) => prev.map((c) => (c.status === "generating" ? { ...c, status: "failed" } : c)));
      if (batchStatus === "generating") {
        setBatchStatus("idle");
        setRunningBatchId(null);
      }
      pushEvent("warn", `${why} Please try again.`);
      say("assistant", `${why} Please try again.`);
    },
    [batchStatus, pushEvent, say, settleVariant],
  );

  useBatchPoller({ batchId: pollId, onBatch: handlePolledBatch, onStop: handlePollStop });

  // A starter chip generates with its own genre/key/mode/tempo (not the defaults),
  // and syncs the brief readout to match.
  const handleExample = useCallback(
    (ex: ExamplePrompt) =>
      handleSubmit(ex.prompt, "ui", { genre: ex.genre, key: ex.key, mode: ex.mode, tempo: ex.tempo }),
    [handleSubmit],
  );

  // ── Step 3: curate ───────────────────────────────────────────────────────────
  const handleApprove = useCallback(
    async (id: string, source: AgentAction["source"] = "ui") => {
      const done = trackAction("approveCandidate", `Recorded approval: ${findLabel(id)}`, source);
      try {
        const c = await api.approve(id);
        setCandidates((prev) => prev.map((x) => (x.id === id ? { ...x, status: c.status } : x)));
        pushEvent("success", `Approved ${findLabel(id)}`);
        done();
      } catch (err) {
        done("error");
        pushEvent("warn", `Approve failed: ${(err as Error).message}`);
      }
    },
    [findLabel, pushEvent, trackAction],
  );

  const handleReject = useCallback(
    async (id: string, reason = "rejected from control room", source: AgentAction["source"] = "ui") => {
      const done = trackAction("rejectCandidate", `Recorded rejection: ${findLabel(id)}`, source);
      try {
        const c = await api.reject(id, reason);
        setCandidates((prev) => prev.map((x) => (x.id === id ? { ...x, status: c.status } : x)));
        pushEvent("warn", `Rejected ${findLabel(id)}`);
        done();
      } catch (err) {
        done("error");
        pushEvent("warn", `Reject failed: ${(err as Error).message}`);
      }
    },
    [findLabel, pushEvent, trackAction],
  );

  // ── Step 4: learn — per-candidate variant ────────────────────────────────────
  const handleVariant = useCallback(
    async (id: string, note = "more energy", source: AgentAction["source"] = "ui") => {
      const parent = candidates.find((c) => c.id === id);
      if (!parent || variantRequests.current.has(id)) return;
      variantRequests.current.add(id);
      setCandidates((prev) => prev.map((c) => (c.id === id ? { ...c, status: "variant_requested" } : c)));
      pushEvent("agent", `Refining a variant of ${parent.label}…`);
      say("assistant", `On it — composing a refined variant of "${parent.label}"${note ? ` (${note})` : ""}.`);
      const done = trackAction("generateVariant", `Composing variant of ${parent.label}`, source);
      try {
        // Returns a 'generating' placeholder; adding it to the board starts the poller,
        // which replaces it with the finished variant.
        const child = await api.variant(id, note);
        variantDone.current.set(child.candidate_id, done);
        setCandidates((prev) =>
          prev.some((c) => c.id === id) ? [...prev, toUiCandidate(child, prev.length + 1)] : prev,
        );
      } catch (err) {
        done("error");
        setCandidates((prev) => prev.map((c) => (c.id === id ? { ...c, status: parent.status } : c)));
        pushEvent("warn", `Variant failed: ${(err as Error).message}`);
      } finally {
        variantRequests.current.delete(id);
      }
    },
    [candidates, pushEvent, say, trackAction],
  );

  // ── Step 4 (batch): refine the whole batch from approvals/rejections ─────────
  const handleRefine = useCallback(
    async (source: AgentAction["source"] = "ui") => {
      if (!batchId) return;
      setBatchStatus("generating");
      setRunningBatchId(null);
      setMobileView("board");
      setPlayingId(null);
      pushEvent("agent", "Refining the next batch from your approvals & rejections…");
      say("assistant", "Learning from your feedback — generating the next iteration.");
      const doneFb = trackAction("extractFeedback", "Parsed approve/reject signal", source);
      const doneRefine = trackAction("refineBatch", "Reweighting strategies from feedback", source);
      try {
        const child = await api.refine(batchId);
        doneFb();
        doneRefine();
        setPrompt((p) => (p ? `${p} (refined)` : p));
        // The child starts 'running' and generates asynchronously; register it so the
        // poller fills in candidates and posts the summary when it ranks.
        applyBatch(child);
        setRunningBatchId(child.batch_id);
      } catch (err) {
        doneFb("error");
        doneRefine("error");
        setBatchStatus("ranked");
        pushEvent("warn", `Refine failed: ${(err as Error).message}`);
      }
    },
    [batchId, applyBatch, pushEvent, say, trackAction],
  );

  // ── Step 5: final ─────────────────────────────────────────────────────────────
  const handleSelectFinal = useCallback(
    async (id: string, source: AgentAction["source"] = "ui") => {
      if (!batchId) return;
      const done = trackAction("selectFinalTrack", `Locking final: ${findLabel(id)}`, source);
      try {
        const batch = await api.selectFinal(batchId, id);
        applyBatch(batch);
        setBatchStatus("completed");
        pushEvent("success", `Selected ${findLabel(id)} as the final track`);
        say("assistant", `"${findLabel(id)}" is locked in as your final track.`);
        done();
      } catch (err) {
        done("error");
        pushEvent("warn", `Select-final failed: ${(err as Error).message}`);
      }
    },
    [batchId, findLabel, applyBatch, pushEvent, say, trackAction],
  );

  const handleTrace = useCallback(
    (id: string) => {
      const c = candidates.find((x) => x.id === id);
      if (c?.traceUrl) {
        window.open(c.traceUrl, "_blank", "noopener,noreferrer");
        pushEvent("info", `Opening Weave trace for ${c.label}`);
      } else {
        pushEvent("info", "No Weave trace link (set WANDB_API_KEY to enable tracing)");
      }
    },
    [candidates, pushEvent],
  );

  const handleTogglePlay = useCallback(
    (id: string) => setPlayingId((cur) => (cur === id ? null : id)),
    [],
  );

  const handleAudioError = useCallback(
    (id: string, message: string) => {
      setPlayingId((cur) => (cur === id ? null : cur));
      pushEvent("warn", `${findLabel(id)}: ${message}`);
    },
    [findLabel, pushEvent],
  );

  const handleNewBatch = useCallback(() => {
    setBatchStatus("idle");
    setCandidates([]);
    setAgents([]);
    setPrompt(null);
    setBatchId(null);
    setRunningBatchId(null);
    setMobileView("board");
    setPlayingId(null);
    pushEvent("info", "New batch — ready for a brief");
    say("assistant", "Ready for a new brief. What should we make next?");
  }, [pushEvent, say]);

  const activeStep = useMemo(() => {
    if (batchStatus === "generating") return 2;
    if (batchStatus === "completed") return 5;
    if (batchStatus === "ranked") {
      const learning = candidates.some((c) => c.status === "variant_requested" || c.parentId);
      return learning ? 4 : 3;
    }
    return 1;
  }, [batchStatus, candidates]);

  const canRefine = useMemo(
    () =>
      batchStatus === "ranked" &&
      candidates.some((c) => c.status === "approved" || c.status === "rejected"),
    [batchStatus, candidates],
  );

  // Live snapshot of what the Copilot "knows" — derived from the real batch.
  const copilotContext = useMemo<CopilotContext>(() => {
    const ranked = [...candidates].sort((a, b) => a.rank - b.rank);
    const top = ranked[0];
    const approved = candidates.filter((c) => c.status === "approved" || c.status === "final").length;
    const rejected = candidates.filter((c) => c.status === "rejected").length;
    const iteration = candidates.some((c) => c.parentId) ? 2 : 1;
    return {
      intent: prompt ?? "—",
      key: top?.key ?? DEFAULT_BRIEF.key,
      tempo: top?.tempo ?? DEFAULT_BRIEF.tempo,
      candidateCount: candidates.length,
      topCandidate: top ? top.label : "—",
      topScore: top?.score ?? 0,
      approved,
      rejected,
      iteration,
      // Confidence: blend the top score with how much the operator has curated.
      confidence: top ? Math.min(0.99, top.score + 0.05 * (approved + rejected)) : 0,
    };
  }, [candidates, prompt]);

  const copilotActions = useMemo<CopilotActionsApi>(
    () => ({
      generate: (p) => handleSubmit(p, "chat"),
      approve: (id) => handleApprove(id, "chat"),
      reject: (id, reason) => handleReject(id, reason ?? "rejected via copilot", "chat"),
      variant: (id, note) => handleVariant(id, note ?? "more energy", "chat"),
      refine: () => handleRefine("chat"),
      selectFinal: (id) => handleSelectFinal(id, "chat"),
    }),
    [handleSubmit, handleApprove, handleReject, handleVariant, handleRefine, handleSelectFinal],
  );

  return (
    <div className="relative z-10 flex h-[100dvh] flex-col overflow-hidden">
      {/* Registers CopilotKit readable context + actions; renders nothing. Gated
          off by default (see CHAT_ENABLED) so the runtime endpoint isn't polled. */}
      {CHAT_ENABLED && (
        <CopilotBridge context={copilotContext} candidates={candidates} actions={copilotActions} />
      )}

      <TopBar
        batchStatus={batchStatus}
        batchId={batchId}
        activeStep={activeStep}
        onNewBatch={handleNewBatch}
      />

      <div className="flex min-h-0 flex-1">
        <ChatPanel
          className={mobileView === "studio" ? "flex" : "hidden"}
          messages={messages}
          busy={batchStatus === "generating"}
          agentActions={agentActions}
          onSubmit={(text) => handleSubmit(text, "ui")}
        />

        <main className={`${mobileView === "board" ? "flex" : "hidden"} min-w-0 flex-1 flex-col lg:flex`}>
          <CandidateBoard
            batchStatus={batchStatus}
            prompt={prompt}
            brief={activeBrief}
            candidates={candidates}
            playingId={playingId}
            skeletonCount={DEFAULT_BRIEF.candidateCount}
            canRefine={canRefine}
            onRefine={handleRefine}
            onExample={handleExample}
            onTogglePlay={handleTogglePlay}
            onApprove={handleApprove}
            onReject={handleReject}
            onVariant={handleVariant}
            onTrace={handleTrace}
            onSelectFinal={handleSelectFinal}
            onAudioError={handleAudioError}
          />
        </main>

        <aside
          className={`${mobileView === "activity" ? "flex" : "hidden"} w-full flex-col gap-5 overflow-y-auto max-lg:*:shrink-0 bg-surface p-5 lg:flex lg:w-[280px] lg:shrink-0 lg:overflow-visible lg:border-l lg:border-line`}
        >
          <SystemStatus services={services} />
          <AgentRoom agents={agents} />
          <ActivityFeed events={events} live={pollId !== null} />
        </aside>
      </div>

      <MobileTabs view={mobileView} onChange={setMobileView} />
    </div>
  );
}
