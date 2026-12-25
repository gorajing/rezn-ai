export default function Loading() {
  return (
    <main className="grid h-[100dvh] place-items-center" role="status" aria-label="Loading the Control Room">
      <span className="rezn-spin h-7 w-7 rounded-full border-2 border-accent/30 border-t-accent" />
    </main>
  );
}
