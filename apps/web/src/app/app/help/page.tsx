import Link from "next/link";
import { NEXUS_NAV_ITEMS } from "@nexus/shared-types";
import { Badge, Card } from "@nexus/ui";

export default function HelpPage() {
  return (
    <div className="mx-auto max-w-4xl space-y-6">
      <div className="border-b border-[var(--nexus-border)] pb-4">
        <h1 className="text-2xl font-semibold">Help & Documentation</h1>
        <p className="mt-1 text-sm text-[var(--nexus-muted-text)]">
          NEXUS Phase 1 Foundation Reference — accurate to implemented capabilities only.
        </p>
      </div>

      <Card className="p-5 space-y-3">
        <h2 className="text-base font-semibold">Keyboard Shortcuts</h2>
        <div className="flex items-center justify-between text-sm">
          <span>Open Command Palette</span>
          <kbd className="rounded border border-[var(--nexus-border)] bg-[var(--nexus-surface-2)] px-2 py-0.5 text-xs">
            Ctrl + K
          </kbd>
        </div>
        <div className="flex items-center justify-between text-sm">
          <span>Close Dialogs / Drawers</span>
          <kbd className="rounded border border-[var(--nexus-border)] bg-[var(--nexus-surface-2)] px-2 py-0.5 text-xs">
            Esc
          </kbd>
        </div>
      </Card>

      <Card className="p-5">
        <h2 className="text-base font-semibold">Platform Module Schedule</h2>
        <p className="mt-1 text-xs text-[var(--nexus-muted-text)]">
          Modules not yet built in Phase 1 are explicitly marked below and in the sidebar.
        </p>
        <ul className="mt-4 divide-y divide-[var(--nexus-border)]">
          {NEXUS_NAV_ITEMS.map((item) => (
            <li key={item.id} className="flex items-center justify-between py-2.5 text-sm">
              <Link href={item.href} className="hover:text-[var(--nexus-accent)]">
                {item.label}
              </Link>
              {item.implemented ? (
                <Badge tone="success">Available (Phase 1)</Badge>
              ) : (
                <Badge tone="neutral">Not yet available · Phase {item.availableInPhase}</Badge>
              )}
            </li>
          ))}
        </ul>
      </Card>
    </div>
  );
}
