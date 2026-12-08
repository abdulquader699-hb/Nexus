import Link from "next/link";
import { notFound } from "next/navigation";
import { NEXUS_NAV_ITEMS } from "@nexus/shared-types";
import { Badge, Card, TheThread } from "@nexus/ui";

export default async function ModuleStatusPage({
  params,
}: {
  params: Promise<{ module: string }>;
}) {
  const { module } = await params;
  const item = NEXUS_NAV_ITEMS.find((n) => n.href === `/app/${module}`);

  if (!item) {
    notFound();
  }

  return (
    <div className="mx-auto max-w-3xl space-y-6">
      <Card className="p-6 sm:p-8">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <Badge tone={item.pillar ?? "neutral"}>
            Phase {item.availableInPhase} · Not yet available
          </Badge>
          <TheThread status="idle" label="Idle — awaiting phase implementation" />
        </div>

        <h1 className="mt-4 text-2xl font-semibold">{item.label}</h1>
        <p className="mt-2 text-sm leading-relaxed text-[var(--nexus-muted-text)]">
          This workspace module is intentionally not simulated in Phase 1. It is scheduled for{" "}
          <strong className="text-[var(--nexus-text)]">Phase {item.availableInPhase}</strong> in{" "}
          <code>docs/TRACEABILITY.md</code> and will be enabled only once real backend execution,
          security checks, and acceptance tests are verified.
        </p>

        <div className="mt-6 flex flex-wrap gap-3">
          <Link
            href="/app"
            className="inline-flex h-9 items-center rounded-[var(--nexus-radius-md)] bg-[var(--nexus-accent)] px-4 text-sm font-medium text-[var(--nexus-accent-fg)]"
          >
            Return to Home Dashboard
          </Link>
          <Link
            href="/app/help"
            className="inline-flex h-9 items-center rounded-[var(--nexus-radius-md)] border border-[var(--nexus-border)] bg-[var(--nexus-surface-2)] px-4 text-sm font-medium text-[var(--nexus-text)]"
          >
            View Roadmap Status
          </Link>
        </div>
      </Card>
    </div>
  );
}
