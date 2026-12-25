import Link from "next/link";

export default function NotFound() {
  return (
    <main className="grid h-[100dvh] place-items-center px-6 text-center">
      <div>
        <h1 className="display-head text-3xl text-fg">Page not found</h1>
        <Link href="/" className="mt-6 inline-block text-sm text-accent underline-offset-4 hover:underline">
          Back to the Control Room
        </Link>
      </div>
    </main>
  );
}
