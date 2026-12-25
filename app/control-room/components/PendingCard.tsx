import type { Candidate } from "../types";
import { XIcon } from "./icons";

// A variant with no music yet: still rendering, or its render failed. It has nothing to
// play, score, or curate, so it shows only what is known.
export function PendingCard({ candidate }: { candidate: Candidate }) {
  const failed = candidate.status === "failed";
  return (
    <article
      aria-busy={!failed}
      className="rezn-rise flex min-h-[160px] flex-col items-center justify-center gap-3 rounded-2xl border border-dashed border-line-2 bg-surface p-5 text-center"
    >
      {failed ? (
        <span className="grid h-8 w-8 place-items-center rounded-full bg-bad/10 text-bad">
          <XIcon className="h-4 w-4" />
        </span>
      ) : (
        <span className="rezn-spin h-6 w-6 rounded-full border-2 border-accent/30 border-t-accent" />
      )}
      <div role="status">
        <h3 className="display-head text-[15px] text-fg">{candidate.label}</h3>
        <p className="mt-1 text-xs text-muted">
          {failed ? "This variant failed. Request it again from the original." : "Composing variant…"}
        </p>
      </div>
    </article>
  );
}
