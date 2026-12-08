import { sql } from "drizzle-orm";
import type { NexusDatabase } from "./client.js";
import { globalModelCatalog } from "./intelligence-schema.js";

export interface CuratedCatalogSeedEntry {
  providerKey: string;
  externalModelId: string;
  displayName: string;
  version: string | null;
  modelLicenseType: "open_weight_permissive" | "open_weight_restricted" | "proprietary" | "unknown";
  licenseName: string | null;
  commercialUseAllowed: boolean | null;
  inferenceHosting: "cloud_third_party" | "local_self_hosted" | "user_custom_endpoint";
  defaultBillingClassification: "free_trial" | "free_tier" | "paid" | "local_self_hosted" | "unknown";
  defaultRetentionPolicy:
    | "zero_data_retention"
    | "no_training"
    | "may_retain_for_improvement"
    | "local_private"
    | "unknown";
  officialLimitsUrl: string | null;
  termsVerifiedAt: Date;
  termsEvidenceSource: string;
  contextWindow: number | null;
}

/**
 * Explicitly curated, auditable reference metadata verified during Phase 0/2.
 * Live model IDs, capabilities, and context limits are discovered and verified per-workspace via live sync/probes.
 */
export const CURATED_GLOBAL_MODEL_CATALOG: readonly CuratedCatalogSeedEntry[] = [
  {
    providerKey: "nvidia",
    externalModelId: "nvidia/llama-3.1-nemotron-70b-instruct",
    displayName: "NVIDIA NIM Reference — Nemotron Series (Verify Live ID)",
    version: null,
    modelLicenseType: "open_weight_restricted",
    licenseName: "NVIDIA Open Model License / Upstream Model Terms",
    commercialUseAllowed: null,
    inferenceHosting: "cloud_third_party",
    defaultBillingClassification: "free_trial",
    defaultRetentionPolicy: "may_retain_for_improvement",
    officialLimitsUrl: "https://build.nvidia.com/",
    termsVerifiedAt: new Date("2026-12-09T00:00:00.000Z"),
    termsEvidenceSource:
      "NVIDIA API Trial Terms (build.nvidia.com): evaluation/prototyping only; production/commercial use requires NVIDIA AI Enterprise.",
    contextWindow: null,
  },
  {
    providerKey: "gemini",
    externalModelId: "gemini-2.5-flash",
    displayName: "Google Gemini Reference (Verify Live v1beta/models)",
    version: null,
    modelLicenseType: "proprietary",
    licenseName: "Google Gemini API Terms of Service",
    commercialUseAllowed: true,
    inferenceHosting: "cloud_third_party",
    defaultBillingClassification: "unknown",
    defaultRetentionPolicy: "unknown",
    officialLimitsUrl: "https://ai.google.dev/gemini-api/terms",
    termsVerifiedAt: new Date("2026-12-09T00:00:00.000Z"),
    termsEvidenceSource:
      "Google Gemini API Terms: Free tier permits training/human review; Paid Billing tier disables training. Retention depends on credential tier.",
    contextWindow: null,
  },
  {
    providerKey: "ollama",
    externalModelId: "local-ollama-reference",
    displayName: "Ollama Local Runtime Reference (Discovered via /api/tags)",
    version: null,
    modelLicenseType: "unknown",
    licenseName: "Per-Model Weight License",
    commercialUseAllowed: null,
    inferenceHosting: "local_self_hosted",
    defaultBillingClassification: "local_self_hosted",
    defaultRetentionPolicy: "local_private",
    officialLimitsUrl: "https://ollama.com/",
    termsVerifiedAt: new Date("2026-12-09T00:00:00.000Z"),
    termsEvidenceSource:
      "Local loopback Ollama runtime: prompts stay on local host; model weight license depends on pulled tag.",
    contextWindow: null,
  },
];

export async function seedGlobalModelCatalog(db: NexusDatabase): Promise<number> {
  let upserted = 0;
  for (const entry of CURATED_GLOBAL_MODEL_CATALOG) {
    await db
      .insert(globalModelCatalog)
      .values({
        providerKey: entry.providerKey,
        externalModelId: entry.externalModelId,
        displayName: entry.displayName,
        version: entry.version,
        modelLicenseType: entry.modelLicenseType,
        licenseName: entry.licenseName,
        commercialUseAllowed: entry.commercialUseAllowed,
        inferenceHosting: entry.inferenceHosting,
        defaultBillingClassification: entry.defaultBillingClassification,
        defaultRetentionPolicy: entry.defaultRetentionPolicy,
        officialLimitsUrl: entry.officialLimitsUrl,
        termsVerifiedAt: entry.termsVerifiedAt,
        termsEvidenceSource: entry.termsEvidenceSource,
        contextWindow: entry.contextWindow,
      })
      .onConflictDoUpdate({
        target: [globalModelCatalog.providerKey, globalModelCatalog.externalModelId],
        set: {
          displayName: entry.displayName,
          modelLicenseType: entry.modelLicenseType,
          licenseName: entry.licenseName,
          commercialUseAllowed: entry.commercialUseAllowed,
          inferenceHosting: entry.inferenceHosting,
          defaultBillingClassification: entry.defaultBillingClassification,
          defaultRetentionPolicy: entry.defaultRetentionPolicy,
          officialLimitsUrl: entry.officialLimitsUrl,
          termsVerifiedAt: entry.termsVerifiedAt,
          termsEvidenceSource: entry.termsEvidenceSource,
          updatedAt: sql`now()`,
        },
      });
    upserted += 1;
  }
  return upserted;
}
