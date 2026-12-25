"use client";

import { useEffect } from "react";

export default function ErrorPage({ error, retry }: { error: unknown; retry: () => void }) {
  useEffect(() => {
    console.error(error);
  }, [error]);

  return (
    <main className="grid h-[100dvh] place-items-center px-6 text-center">
      <div>
        <h1 className="display-head text-3xl text-fg">The Control Room hit an error</h1>
        <p className="mx-auto mt-3 max-w-sm text-sm text-muted">
          Tracks you generated are still on the server, but this page lost its place.
        </p>
        <button
          onClick={() => retry()}
          className="mt-6 rounded-full border border-line-2 bg-surface-2 px-5 py-2 text-sm font-medium text-fg transition-colors hover:border-accent/50 hover:text-accent"
        >
          Try again
        </button>
      </div>
    </main>
  );
}
