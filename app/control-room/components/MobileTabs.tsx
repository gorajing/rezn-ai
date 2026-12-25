export type MobileView = "studio" | "board" | "activity";

const TABS: { id: MobileView; label: string }[] = [
  { id: "studio", label: "Studio" },
  { id: "board", label: "Tracks" },
  { id: "activity", label: "Activity" },
];

// Below lg the three columns do not fit side by side, so one shows at a time.
export function MobileTabs({ view, onChange }: { view: MobileView; onChange: (view: MobileView) => void }) {
  return (
    <nav
      aria-label="Panels"
      className="grid shrink-0 grid-cols-3 border-t border-line bg-surface pb-[env(safe-area-inset-bottom)] lg:hidden"
    >
      {TABS.map((tab) => (
        <button
          key={tab.id}
          onClick={() => onChange(tab.id)}
          aria-current={view === tab.id ? "true" : undefined}
          className={`border-t-2 py-3.5 text-xs font-medium transition-colors ${
            view === tab.id ? "border-accent text-accent" : "border-transparent text-muted"
          }`}
        >
          {tab.label}
        </button>
      ))}
    </nav>
  );
}
