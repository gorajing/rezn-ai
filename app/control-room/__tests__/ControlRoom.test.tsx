import { act, fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, expect, test, vi } from "vitest";
import { api, ApiError } from "../../lib/api";
import { ControlRoom } from "../ControlRoom";
import { POLL_STALL_MS } from "../useBatchPoller";
import { apiBatch, apiCandidate, doctor } from "./fixtures";

const tick = (ms = 0) => act(() => vi.advanceTimersByTimeAsync(ms));

beforeEach(() => {
  vi.useFakeTimers();
  vi.spyOn(api, "doctor").mockResolvedValue(doctor);
});

async function submitBrief(text = "deep techno") {
  fireEvent.change(screen.getByPlaceholderText(/describe the music/i), { target: { value: text } });
  fireEvent.click(screen.getByRole("button", { name: "Send" }));
  await tick();
}

async function rankedBoard() {
  vi.spyOn(api, "startBatch").mockResolvedValue(apiBatch("batch_1", { status: "running" }));
  const getBatch = vi
    .spyOn(api, "getBatch")
    .mockResolvedValue(apiBatch("batch_1", { candidates: [apiCandidate("cand_a")] }));
  render(<ControlRoom />);
  await submitBrief();
  await tick();
  return getBatch;
}

const cards = () => screen.queryAllByRole("article");

test("a running batch is polled until it ranks, then polling stops", async () => {
  vi.spyOn(api, "startBatch").mockResolvedValue(apiBatch("batch_1", { status: "running" }));
  const getBatch = vi
    .spyOn(api, "getBatch")
    .mockResolvedValueOnce(apiBatch("batch_1", { status: "running" }))
    .mockRejectedValueOnce(new Error("network blip"))
    .mockResolvedValue(apiBatch("batch_1", { candidates: [apiCandidate("cand_a"), apiCandidate("cand_b")] }));
  render(<ControlRoom />);
  await submitBrief();
  expect(cards()).toHaveLength(0);
  await tick(2000);
  await tick(2000);
  expect(cards()).toHaveLength(2);
  const calls = getBatch.mock.calls.length;
  await tick(10_000);
  expect(getBatch.mock.calls.length).toBe(calls);
});

test("a failed batch says so and returns to the start", async () => {
  vi.spyOn(api, "startBatch").mockResolvedValue(apiBatch("batch_1", { status: "running" }));
  vi.spyOn(api, "getBatch").mockResolvedValue(apiBatch("batch_1", { status: "failed" }));
  render(<ControlRoom />);
  await submitBrief();
  expect(screen.getAllByText(/generation failed/i).length).toBeGreaterThan(0);
  expect(screen.getByText(/start from a vibe/i)).toBeDefined();
});

test("refining shows the child batch even while its request is still in flight", async () => {
  const getBatch = await rankedBoard();
  vi.spyOn(api, "approve").mockResolvedValue(apiCandidate("cand_a", { status: "approved" }));
  fireEvent.click(screen.getByRole("button", { name: "Approve" }));
  await tick();

  const child = { parent_batch_id: "batch_1" };
  vi.spyOn(api, "refine").mockImplementation(
    () =>
      new Promise((resolve) =>
        setTimeout(() => resolve(apiBatch("batch_2", { ...child, status: "running" })), 500),
      ),
  );
  getBatch.mockImplementation(async (id) =>
    id === "batch_1"
      ? apiBatch("batch_1", { candidates: [apiCandidate("cand_a", { status: "approved" })] })
      : apiBatch("batch_2", {
          ...child,
          candidates: [apiCandidate("cand_x"), apiCandidate("cand_y"), apiCandidate("cand_z")],
        }),
  );
  fireEvent.click(screen.getByRole("button", { name: /refine from feedback/i }));
  await tick(500);
  await tick(2000);
  expect(cards()).toHaveLength(3);
});

test("a batch that expired on the server stops the wait", async () => {
  vi.spyOn(api, "startBatch").mockResolvedValue(apiBatch("batch_1", { status: "running" }));
  const getBatch = vi.spyOn(api, "getBatch").mockRejectedValue(new ApiError(404, "Batch not found"));
  render(<ControlRoom />);
  await submitBrief();
  expect(screen.getAllByText(/expired on the server/i).length).toBeGreaterThan(0);
  await tick(10_000);
  expect(getBatch).toHaveBeenCalledTimes(1);
});

test("a batch that never progresses stops the wait", async () => {
  vi.spyOn(api, "startBatch").mockResolvedValue(apiBatch("batch_1", { status: "running" }));
  vi.spyOn(api, "getBatch").mockResolvedValue(apiBatch("batch_1", { status: "running" }));
  render(<ControlRoom />);
  await submitBrief();
  await tick(POLL_STALL_MS - 4000);
  expect(screen.queryByText(/start from a vibe/i)).toBeNull();
  await tick(8000);
  expect(screen.getAllByText(/stopped making progress/i).length).toBeGreaterThan(0);
  expect(screen.getByText(/start from a vibe/i)).toBeDefined();
});

const placeholder = () =>
  apiCandidate("cand_v", {
    status: "generating",
    parent_candidate_id: "cand_a",
    audio_url: null,
    technical_score: 0,
  });

test("a variant shows as composing, then becomes a card", async () => {
  const getBatch = await rankedBoard();
  const variant = vi.spyOn(api, "variant").mockResolvedValue(placeholder());
  const parent = apiCandidate("cand_a", { status: "variant_requested" });
  getBatch.mockResolvedValue(apiBatch("batch_1", { candidates: [parent, placeholder()] }));

  const button = screen.getByRole("button", { name: "Variant" });
  fireEvent.click(button);
  fireEvent.click(button); // a double click must not request two
  await tick();
  expect(variant).toHaveBeenCalledTimes(1);
  expect(screen.getByText("Composing variant…")).toBeDefined();
  expect(screen.getByRole("button", { name: "Composing…" })).toHaveProperty("disabled", true);

  getBatch.mockResolvedValue(
    apiBatch("batch_1", {
      candidates: [parent, apiCandidate("cand_v", { parent_candidate_id: "cand_a" })],
    }),
  );
  await tick(2000);
  expect(screen.queryByText("Composing variant…")).toBeNull();
  expect(screen.getAllByRole("button", { name: "Variant" })).toHaveLength(2);
});

test("a failed variant is shown as failed and can be requested again", async () => {
  const getBatch = await rankedBoard();
  vi.spyOn(api, "variant").mockResolvedValue(placeholder());
  getBatch.mockResolvedValue(
    apiBatch("batch_1", { candidates: [apiCandidate("cand_a"), { ...placeholder(), status: "failed" }] }),
  );
  fireEvent.click(screen.getByRole("button", { name: "Variant" }));
  await tick();
  expect(screen.getByText(/this variant failed/i)).toBeDefined();
  expect(screen.getByRole("button", { name: "Variant" })).toHaveProperty("disabled", false);
});

test("a rejected variant request restores the parent", async () => {
  await rankedBoard();
  vi.spyOn(api, "variant").mockRejectedValue(new ApiError(429, "Rate limit exceeded"));
  fireEvent.click(screen.getByRole("button", { name: "Variant" }));
  await tick();
  expect(screen.queryByText("Variant requested")).toBeNull();
  expect(screen.getByText(/variant failed: 429/i)).toBeDefined();
});
