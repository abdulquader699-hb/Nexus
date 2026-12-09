import { z } from "zod";

export const ProviderKeySchema = z.enum([
  "nvidia",
  "gemini",
  "groq",
  "openrouter",
  "ollama",
  "openai_compat",
  "test_adapter",
]);
export type ProviderKey = z.infer<typeof ProviderKeySchema>;

export const ModelLicenseTypeSchema = z.enum([
  "open_weight_permissive",
  "open_weight_restricted",
  "proprietary",
  "unknown",
]);
export type ModelLicenseType = z.infer<typeof ModelLicenseTypeSchema>;

export const InferenceHostingSchema = z.enum([
  "cloud_third_party",
  "local_self_hosted",
  "user_custom_endpoint",
]);
export type InferenceHosting = z.infer<typeof InferenceHostingSchema>;

export const BillingClassificationSchema = z.enum([
  "free_trial",
  "free_tier",
  "paid",
  "local_self_hosted",
  "unknown",
]);
export type BillingClassification = z.infer<typeof BillingClassificationSchema>;

export const DataRetentionPolicySchema = z.enum([
  "zero_data_retention",
  "no_training",
  "may_retain_for_improvement",
  "local_private",
  "unknown",
]);
export type DataRetentionPolicy = z.infer<typeof DataRetentionPolicySchema>;

export const CapabilityNameSchema = z.enum([
  "streaming",
  "tools",
  "vision",
  "structured_output",
  "reasoning_effort",
]);
export type CapabilityName = z.infer<typeof CapabilityNameSchema>;

export const CapabilityStateSchema = z.enum(["supported", "unsupported", "unknown"]);
export type CapabilityState = z.infer<typeof CapabilityStateSchema>;

export const VerificationMethodSchema = z.enum([
  "live_probe",
  "provider_api_metadata",
  "curated_docs",
  "unverified",
]);
export type VerificationMethod = z.infer<typeof VerificationMethodSchema>;

export const ModelAvailabilitySchema = z.enum([
  "verified",
  "unverified",
  "deprecated",
  "retired",
]);
export type ModelAvailability = z.infer<typeof ModelAvailabilitySchema>;

export const CredentialSharingScopeSchema = z.enum(["personal", "workspace"]);
export type CredentialSharingScope = z.infer<typeof CredentialSharingScopeSchema>;

// Never exposes plaintext secret or encryptedSecret ciphertext
export const ProviderCredentialSummarySchema = z.object({
  id: z.string().uuid(),
  workspaceId: z.string().uuid(),
  createdByUserId: z.string().nullable().optional(),
  providerKey: ProviderKeySchema,
  nickname: z.string().min(1).max(80),
  sharingScope: CredentialSharingScopeSchema.default("workspace"),
  baseUrl: z.string().nullable(),
  keyVersion: z.number().int().min(1),
  keyFingerprint: z.string(),
  isEnabled: z.boolean(),
  priority: z.number().int(),
  billingClassification: BillingClassificationSchema,
  dataRetentionPolicy: DataRetentionPolicySchema,
  termsVerifiedAt: z.string().nullable(),
  termsEvidenceSource: z.string().nullable(),
  lastSuccessAt: z.string().nullable(),
  lastErrorCode: z.string().nullable(),
  lastErrorMessage: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type ProviderCredentialSummaryDto = z.infer<typeof ProviderCredentialSummarySchema>;

export const CreateProviderCredentialSchema = z.object({
  providerKey: ProviderKeySchema,
  nickname: z.string().trim().min(2).max(80),
  sharingScope: CredentialSharingScopeSchema.default("workspace"),
  baseUrl: z.string().url().optional(),
  secret: z.string().min(1).max(4096).optional(),
  priority: z.number().int().min(1).max(1000).optional(),
  billingClassification: BillingClassificationSchema.default("unknown"),
  dataRetentionPolicy: DataRetentionPolicySchema.default("unknown"),
  termsVerifiedAt: z.string().datetime().optional(),
  termsEvidenceSource: z.string().trim().max(500).optional(),
});

export const UpdateProviderCredentialSchema = z.object({
  nickname: z.string().trim().min(2).max(80).optional(),
  sharingScope: CredentialSharingScopeSchema.optional(),
  baseUrl: z.string().url().nullable().optional(),
  // Omitted secret retains existing encrypted credential
  secret: z.string().min(1).max(4096).optional(),
  isEnabled: z.boolean().optional(),
  priority: z.number().int().min(1).max(1000).optional(),
  billingClassification: BillingClassificationSchema.optional(),
  dataRetentionPolicy: DataRetentionPolicySchema.optional(),
  termsVerifiedAt: z.string().datetime().nullable().optional(),
  termsEvidenceSource: z.string().trim().max(500).nullable().optional(),
});

export const CapabilityEvidenceDtoSchema = z.object({
  capability: CapabilityNameSchema,
  state: CapabilityStateSchema,
  verificationMethod: VerificationMethodSchema,
  evidenceSummary: z.string(),
  verifiedAt: z.string().nullable(),
  measuredLatencyMs: z.number().int().nullable(),
});
export type CapabilityEvidenceDto = z.infer<typeof CapabilityEvidenceDtoSchema>;

export const GlobalModelCatalogDtoSchema = z.object({
  id: z.string().uuid(),
  providerKey: ProviderKeySchema,
  externalModelId: z.string(),
  displayName: z.string(),
  version: z.string().nullable(),
  modelLicenseType: ModelLicenseTypeSchema,
  licenseName: z.string().nullable(),
  commercialUseAllowed: z.boolean().nullable(),
  inferenceHosting: InferenceHostingSchema,
  defaultBillingClassification: BillingClassificationSchema,
  defaultRetentionPolicy: DataRetentionPolicySchema,
  officialLimitsUrl: z.string().nullable(),
  termsVerifiedAt: z.string().nullable(),
  termsEvidenceSource: z.string().nullable(),
  contextWindow: z.number().int().nullable(),
});
export type GlobalModelCatalogDto = z.infer<typeof GlobalModelCatalogDtoSchema>;

export const WorkspaceModelDtoSchema = z.object({
  id: z.string().uuid(),
  workspaceId: z.string().uuid(),
  credentialId: z.string().uuid(),
  globalCatalogId: z.string().uuid().nullable(),
  providerKey: ProviderKeySchema,
  externalModelId: z.string(),
  displayName: z.string(),
  version: z.string().nullable(),
  availabilityState: ModelAvailabilitySchema,
  contextWindow: z.number().int().nullable(),
  pricingMetadata: z.record(z.string(), z.unknown()).nullable().optional(),
  capabilities: z.array(CapabilityEvidenceDtoSchema),
  updatedAt: z.string(),
});
export type WorkspaceModelDto = z.infer<typeof WorkspaceModelDtoSchema>;

export const TaskCategorySchema = z.enum([
  "general",
  "website_building",
  "planning_review",
  "debugging",
  "vision",
  "fast_classification",
]);
export type TaskCategory = z.infer<typeof TaskCategorySchema>;

export const RouterModeSchema = z.enum([
  "manual",
  "auto",
  "best_reasoning",
  "coding",
  "fast",
  "vision",
  "local_only",
  "cost_optimised",
]);
export type RouterMode = z.infer<typeof RouterModeSchema>;

export const WorkspaceAiLimitsSchema = z.object({
  workspaceId: z.string().uuid(),
  requestsPerUserPerMinute: z.number().int().min(1).max(1000),
  requestsPerWorkspacePerMinute: z.number().int().min(1).max(5000),
  maxConcurrentStreamsPerUser: z.number().int().min(1).max(20),
  maxConcurrentStreamsPerWorkspace: z.number().int().min(1).max(100),
  maxOutputTokensCap: z.number().int().min(64).max(131072).nullable(),
  allowFreeTrialProviders: z.boolean(),
  allowedProviderKeys: z.array(ProviderKeySchema).nullable(),
  updatedAt: z.string(),
});

export const UpdateWorkspaceAiLimitsSchema = WorkspaceAiLimitsSchema.omit({
  workspaceId: true,
  updatedAt: true,
}).partial();

export const MessageStatusSchema = z.enum([
  "streaming",
  "completed",
  "interrupted",
  "cancelled",
  "failed",
]);
export type MessageStatus = z.infer<typeof MessageStatusSchema>;

export const ConversationParametersSchema = z.object({
  temperature: z.number().min(0).max(2).optional(),
  maxOutputTokens: z.number().int().min(1).max(131072).optional(),
  reasoningEffort: z.enum(["low", "medium", "high"]).optional(),
  platformCatalogModelId: z.string().uuid().optional(),
});
export type ConversationParameters = z.infer<typeof ConversationParametersSchema>;

export const StreamMessageRequestSchema = z.object({
  clientRequestId: z.string().uuid(),
  mode: z.enum(["send", "edit", "regenerate"]).default("send"),
  targetMessageId: z.string().uuid().optional(),
  content: z.string().trim().min(1).max(100_000).optional(),
  attachmentIds: z.array(z.string().uuid()).max(4).optional(),
  selectedModelId: z.string().uuid().optional(),
  platformCatalogModelId: z.string().uuid().optional(),
  routerMode: RouterModeSchema.optional(),
  taskCategory: TaskCategorySchema.optional(),
  parameters: ConversationParametersSchema.optional(),
});

export const ConversationDtoSchema = z.object({
  id: z.string().uuid(),
  workspaceId: z.string().uuid(),
  projectId: z.string().uuid().nullable(),
  createdByUserId: z.string(),
  visibility: z.literal("private"),
  title: z.string(),
  folderName: z.string().nullable(),
  isPinned: z.boolean(),
  isTemporary: z.boolean(),
  temporaryExpiresAt: z.string().nullable().optional(),
  systemInstruction: z.string().nullable(),
  selectedModelId: z.string().uuid().nullable(),
  routerMode: RouterModeSchema,
  defaultParameters: ConversationParametersSchema.nullable().optional(),
  activeLeafMessageId: z.string().uuid().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type ConversationDto = z.infer<typeof ConversationDtoSchema>;

export const WorkspacePlatformPolicyDtoSchema = z.object({
  workspaceId: z.string().uuid(),
  allowPlatformCredentials: z.boolean(),
  workspaceOptOut: z.boolean(),
  isSuspended: z.boolean(),
  suspensionReason: z.string().nullable(),
  suspendedAt: z.string().nullable(),
  allowedProviderKeys: z.array(ProviderKeySchema).nullable(),
  allowedExternalModelIds: z.array(z.string()).nullable(),
  dailyRequestLimit: z.number().int(),
  monthlyRequestLimit: z.number().int(),
  monthlyTokenLimit: z.number().int().nullable(),
  monthlySpendCapUsd: z.number().nullable(),
  perUserDailyRequestLimit: z.number().int(),
  grantedByUserId: z.string().nullable(),
  grantedAt: z.string().nullable(),
  updatedAt: z.string(),
  usageSummary: z
    .object({
      dailyRequestsUsed: z.number().int(),
      monthlyRequestsUsed: z.number().int(),
      monthlyTokensUsed: z.number().int(),
      monthlySpendUsd: z.number(),
      userDailyRequestsUsed: z.number().int(),
    })
    .optional(),
});
export type WorkspacePlatformPolicyDto = z.infer<typeof WorkspacePlatformPolicyDtoSchema>;

export const AdminUpdateWorkspacePlatformPolicySchema = z.object({
  allowPlatformCredentials: z.boolean(),
  isSuspended: z.boolean().optional(),
  suspensionReason: z.string().max(500).nullable().optional(),
  allowedProviderKeys: z.array(ProviderKeySchema).nullable().optional(),
  allowedExternalModelIds: z.array(z.string().min(1).max(200)).nullable().optional(),
  dailyRequestLimit: z.number().int().min(1).max(100000).optional(),
  monthlyRequestLimit: z.number().int().min(1).max(5000000).optional(),
  monthlyTokenLimit: z.number().int().min(1).max(1000000000).nullable().optional(),
  monthlySpendCapUsd: z.number().min(0).max(100000).nullable().optional(),
  perUserDailyRequestLimit: z.number().int().min(1).max(50000).optional(),
});

export const WorkspacePlatformOptOutSchema = z.object({
  workspaceOptOut: z.boolean(),
});
