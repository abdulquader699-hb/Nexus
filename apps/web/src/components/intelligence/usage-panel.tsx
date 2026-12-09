"use client";

import * as React from "react";
import { RefreshCw } from "lucide-react";
import { Badge, Button, Card } from "@nexus/ui";
import type { UsageSummaryResponse } from "@/lib/intelligence-api";

export function UsagePanel({
  usage,
  loading,
  error,
  onRefresh,
}: {
  usage: UsageSummaryResponse | null;
  loading: boolean;
  error: string | null;
  onRefresh: () => void;
}): React.ReactElement {
  return (
    <div className="mx-auto w-full min-w-0 max-w-6xl space-y-6 p-4 sm:p-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="text-base font-semibold">Intelligence Usage &amp; Verified Cost Accounting</h2>
          <p className="text-xs text-[var(--nexus-muted-text)]">
            Displays only provider-reported token counts and verified tariff costs. Events lacking pricing or token metadata remain marked unknown rather than $0.
          </p>
        </div>
        <Button type="button" variant="secondary" size="sm" onClick={onRefresh} disabled={loading}>
          <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
          {loading ? "Refreshing..." : "Refresh"}
        </Button>
      </div>

      {error ? (
        <div className="rounded-[var(--nexus-radius-md)] border border-[var(--nexus-error)]/40 bg-[var(--nexus-error)]/10 px-4 py-2.5 text-xs text-[var(--nexus-error)]">
          {error}
        </div>
      ) : null}

      {usage ? (
        <>
          <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
            <Card className="p-4">
              <div className="text-xs text-[var(--nexus-muted-text)]">Total Requests</div>
              <div className="mt-1 text-2xl font-semibold">{usage.summary.totalEvents}</div>
            </Card>
            <Card className="p-4">
              <div className="text-xs text-[var(--nexus-muted-text)]">Reported Tokens</div>
              <div className="mt-1 font-[family-name:var(--font-geist-mono)] text-lg font-semibold">
                {usage.summary.totalPromptTokens.toLocaleString()}p /{" "}
                {usage.summary.totalCompletionTokens.toLocaleString()}c
              </div>
            </Card>
            <Card className="p-4">
              <div className="text-xs text-[var(--nexus-muted-text)]">
                Verified Known Cost ({usage.summary.knownCostEventCount} events)
              </div>
              {usage.summary.knownCostEventCount > 0 ? (
                <div className="mt-1 font-[family-name:var(--font-geist-mono)] text-2xl font-semibold text-[var(--nexus-success)]">
                  ${usage.summary.knownCostUsdTotal}
                </div>
              ) : (
                <div className="mt-1 text-base font-semibold text-[var(--nexus-muted-text)]">
                  Unknown <span className="block text-[10px] font-normal">(no verified pricing metadata)</span>
                </div>
              )}
            </Card>
            <Card className="p-4">
              <div className="text-xs text-[var(--nexus-muted-text)]">Unknown-Cost Events</div>
              <div className="mt-1 text-2xl font-semibold text-[var(--nexus-warning)]">
                {usage.summary.unknownCostEventCount}
              </div>
              <p className="mt-0.5 text-[10px] text-[var(--nexus-muted-text)]">
                Missing pricing metadata or token counts
              </p>
            </Card>
          </div>

          <Card className="min-w-0 overflow-hidden p-5">
            {usage.items.length === 0 ? (
              <p className="text-xs text-[var(--nexus-muted-text)]">
                No Intelligence usage events recorded yet in this workspace.
              </p>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full border-collapse text-left text-xs">
                  <thead>
                    <tr className="border-b border-[var(--nexus-border)] text-[var(--nexus-muted-text)]">
                      <th className="py-2 pr-3 font-medium">Time</th>
                      <th className="py-2 pr-3 font-medium">Provider / Model</th>
                      <th className="py-2 pr-3 font-medium">Ownership</th>
                      <th className="py-2 pr-3 font-medium">Status</th>
                      <th className="py-2 pr-3 font-medium">Tokens</th>
                      <th className="py-2 pr-3 font-medium">Latency</th>
                      <th className="py-2 pr-3 font-medium">Reported Cost</th>
                      <th className="py-2 font-medium">Route Reason</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[var(--nexus-border)]/70">
                    {usage.items.map((ev) => (
                      <tr key={ev.id}>
                        <td className="py-2 pr-3 whitespace-nowrap text-[var(--nexus-muted-text)]">
                          {new Date(ev.createdAt).toLocaleString()}
                        </td>
                        <td className="py-2 pr-3 font-[family-name:var(--font-geist-mono)]">
                          {ev.providerKey}:{ev.externalModelId}
                        </td>
                        <td className="py-2 pr-3">
                          <Badge
                            tone={
                              ev.credentialOwnership === "platform"
                                ? "development"
                                : ev.credentialOwnership === "personal"
                                  ? "intelligence"
                                  : "neutral"
                            }
                          >
                            {ev.credentialOwnership ?? "workspace"}
                          </Badge>
                        </td>
                        <td className="py-2 pr-3">
                          <Badge
                            tone={
                              ev.status === "completed"
                                ? "success"
                                : ev.status === "interrupted"
                                  ? "warning"
                                  : ev.status === "cancelled"
                                    ? "neutral"
                                    : "error"
                            }
                          >
                            {ev.status}
                          </Badge>
                        </td>
                        <td className="py-2 pr-3 font-[family-name:var(--font-geist-mono)]">
                          {ev.promptTokens !== null
                            ? `${ev.promptTokens} / ${ev.completionTokens ?? "?"}`
                            : "Not reported"}
                        </td>
                        <td className="py-2 pr-3 font-[family-name:var(--font-geist-mono)]">
                          {ev.latencyMs}ms
                        </td>
                        <td className="py-2 pr-3 font-[family-name:var(--font-geist-mono)]">
                          {ev.reportedCostUsd !== null ? (
                            `$${ev.reportedCostUsd}`
                          ) : (
                            <span className="text-[var(--nexus-warning)]">Unknown</span>
                          )}
                        </td>
                        <td className="py-2 max-w-xs truncate text-[var(--nexus-muted-text)]" title={ev.routeReason}>
                          {ev.routeReason}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </Card>
        </>
      ) : (
        <Card className="p-6 text-xs text-[var(--nexus-muted-text)]">
          {loading ? "Loading usage events..." : "Usage data unavailable."}
        </Card>
      )}
    </div>
  );
}
