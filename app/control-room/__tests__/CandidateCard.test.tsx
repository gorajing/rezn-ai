import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { toUiCandidate } from "../../lib/api";
import { CandidateCard } from "../components/CandidateCard";
import { apiCandidate } from "./fixtures";

const noop = () => undefined;

function card(over: Partial<Parameters<typeof CandidateCard>[0]> = {}) {
  return (
    <CandidateCard
      candidate={toUiCandidate(apiCandidate("cand_a"), 1)}
      playing={false}
      variantPending={false}
      onTogglePlay={noop}
      onApprove={noop}
      onReject={noop}
      onVariant={noop}
      onTrace={noop}
      onSelectFinal={noop}
      onAudioError={noop}
      {...over}
    />
  );
}

const audio = (root: HTMLElement) => root.querySelector("audio")!;

test("audio that cannot load falls back to plain playback, then says it is unavailable", () => {
  const onAudioError = vi.fn();
  const { container } = render(card({ onAudioError }));
  expect(audio(container).getAttribute("crossorigin")).toBe("anonymous");

  fireEvent.error(audio(container)); // e.g. the host sent no CORS header
  expect(audio(container).hasAttribute("crossorigin")).toBe(false);
  expect(onAudioError).not.toHaveBeenCalled();

  fireEvent.error(audio(container)); // the file really is missing
  expect(audio(container)).toBeNull();
  expect(onAudioError).toHaveBeenCalledOnce();
  expect(screen.getByText("Preview unavailable")).toBeDefined();
  expect(screen.getByRole("button", { name: "Play" })).toHaveProperty("disabled", true);
  expect(screen.queryByRole("slider")).toBeNull();
});

test("blocked playback is reported, an interrupted load is not", async () => {
  const onAudioError = vi.fn();
  const play = vi.spyOn(HTMLMediaElement.prototype, "play");
  play.mockRejectedValue(new DOMException("interrupted", "AbortError"));
  const { rerender } = render(card({ onAudioError, playing: true }));
  await act(async () => undefined);
  expect(onAudioError).not.toHaveBeenCalled();

  rerender(card({ onAudioError, playing: false }));
  play.mockRejectedValue(new DOMException("no gesture", "NotAllowedError"));
  rerender(card({ onAudioError, playing: true }));
  await act(async () => undefined);
  expect(onAudioError).toHaveBeenCalledOnce();
});

test("the seek slider announces a time, not a percentage", () => {
  const { container } = render(card());
  Object.defineProperty(audio(container), "duration", { value: 65 });
  fireEvent(audio(container), new Event("loadedmetadata"));
  expect(screen.getByRole("slider").getAttribute("aria-valuetext")).toBe("0:00 of 1:05");
});

// ── Waveform source: loudness over time, never the frequency spectrum ─────────
let contextState: AudioContextState;
const createSource = vi.fn(() => ({ connect: noop, disconnect: noop }));
const getByteFrequencyData = vi.fn();

class FakeAudioContext {
  state = contextState;
  destination = {};
  resume = () => (this.state === "running" ? Promise.resolve() : new Promise(() => undefined));
  close = () => Promise.resolve();
  createMediaElementSource = createSource;
  createAnalyser = () => ({
    fftSize: 0,
    connect: noop,
    disconnect: noop,
    getByteFrequencyData,
    // A full-scale square wave: RMS 1.
    getByteTimeDomainData: (out: Uint8Array) => out.forEach((_, i) => (out[i] = i % 2 ? 255 : 0)),
  });
}

beforeEach(() => {
  contextState = "running";
  createSource.mockClear();
  vi.stubGlobal("AudioContext", FakeAudioContext);
});
afterEach(() => vi.unstubAllGlobals());

test("a flat, loud track draws flat bars to the end", async () => {
  vi.useFakeTimers({ toFake: ["requestAnimationFrame", "cancelAnimationFrame", "performance"] });
  const { container, rerender } = render(card());
  const el = audio(container);
  let position = 0;
  Object.defineProperty(el, "duration", { value: 44 }); // one second per bar
  Object.defineProperty(el, "currentTime", { get: () => position });
  rerender(card({ playing: true }));
  await act(async () => undefined);
  for (position = 0.5; position < 44; position += 1) {
    await act(() => vi.advanceTimersByTimeAsync(48));
  }
  await act(() => vi.advanceTimersByTimeAsync(100)); // let the last bar commit
  const bars = [...screen.getByRole("slider").children] as HTMLElement[];
  expect(bars).toHaveLength(44);
  expect(new Set(bars.map((b) => b.style.height))).toEqual(new Set(["100%"]));
  expect(getByteFrequencyData).not.toHaveBeenCalled();
});

test("a blocked audio context does not take over, and so silence, the element", async () => {
  contextState = "suspended";
  render(card({ playing: true }));
  await act(async () => undefined);
  expect(createSource).not.toHaveBeenCalled();
});
