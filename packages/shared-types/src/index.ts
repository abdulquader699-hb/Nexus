import { z } from "zod";
import { isAccentAllowedForTheme } from "@nexus/design-tokens";

export * from "./intelligence.js";
export * from "./phase3.js";

export const ApiErrorSchema = z.object({
  error: z.object({
    code: z.string(),
    message: z.string(),
    requestId: z.string().optional(),
    details: z.unknown().optional(),
  }),
});

export type ApiErrorResponse = z.infer<typeof ApiErrorSchema>;

export const HealthResponseSchema = z.object({
  status: z.enum(["ok", "degraded"]),
  version: z.string(),
  database: z.enum(["connected", "unreachable"]),
  timestamp: z.string(),
});

export const WorkspaceRoleSchema = z.enum(["owner", "admin", "member", "viewer"]);
export type WorkspaceRole = z.infer<typeof WorkspaceRoleSchema>;

export const WorkspaceLifecycleStateSchema = z.enum([
  "active",
  "deletion_requested",
  "grace_period",
  "purging",
  "deleted",
]);
export type WorkspaceLifecycleState = z.infer<typeof WorkspaceLifecycleStateSchema>;

export const WorkspaceSchema = z.object({
  id: z.string().uuid(),
  name: z.string().min(1).max(80),
  slug: z.string().min(1).max(80),
  role: WorkspaceRoleSchema,
  lifecycleState: WorkspaceLifecycleStateSchema.optional(),
  deletionRequestedAt: z.string().nullable().optional(),
  graceExpiresAt: z.string().nullable().optional(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type WorkspaceDto = z.infer<typeof WorkspaceSchema>;

export const CreateWorkspaceSchema = z.object({
  name: z.string().trim().min(2, "Workspace name must be at least 2 characters").max(80),
});

export const UpdateWorkspaceSchema = z.object({
  name: z.string().trim().min(2).max(80),
});

export const ProjectStatusSchema = z.enum(["active", "paused", "archived"]);

export const ProjectSchema = z.object({
  id: z.string().uuid(),
  workspaceId: z.string().uuid(),
  name: z.string(),
  slug: z.string(),
  description: z.string().nullable(),
  status: ProjectStatusSchema,
  createdByUserId: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type ProjectDto = z.infer<typeof ProjectSchema>;

export const CreateProjectSchema = z.object({
  name: z.string().trim().min(2, "Project name must be at least 2 characters").max(100),
  description: z.string().trim().max(1000).optional(),
});

export const UpdateProjectSchema = z.object({
  name: z.string().trim().min(2).max(100).optional(),
  description: z.string().trim().max(1000).nullable().optional(),
  status: ProjectStatusSchema.optional(),
});

export const ThemeModeSchema = z.enum(["dark", "light"]);
export const DensitySchema = z.enum(["compact", "comfortable"]);
export const AnimationIntensitySchema = z.enum(["full", "subtle", "none"]);

export const WorkspaceSettingsSchema = z.object({
  workspaceId: z.string().uuid(),
  theme: ThemeModeSchema,
  accentColor: z.string().regex(/^#[0-9a-fA-F]{6}$/),
  density: DensitySchema,
  sidebarCollapsed: z.boolean(),
  animationIntensity: AnimationIntensitySchema,
  reducedMotion: z.boolean(),
  updatedAt: z.string(),
});
export type WorkspaceSettingsDto = z.infer<typeof WorkspaceSettingsSchema>;

export const UpdateWorkspaceSettingsSchema = z
  .object({
    theme: ThemeModeSchema.optional(),
    accentColor: z
      .string()
      .regex(/^#[0-9a-fA-F]{6}$/, "Accent color must be a 6-digit hex value")
      .optional(),
    density: DensitySchema.optional(),
    sidebarCollapsed: z.boolean().optional(),
    animationIntensity: AnimationIntensitySchema.optional(),
    reducedMotion: z.boolean().optional(),
  })
  .superRefine((data, ctx) => {
    if (data.accentColor && data.theme) {
      if (!isAccentAllowedForTheme(data.accentColor, data.theme)) {
        ctx.addIssue({
          code: "custom",
          path: ["accentColor"],
          message: "Accent color does not meet WCAG AA contrast requirements for the selected theme.",
        });
      }
    }
  });

export interface NavItemDefinition {
  id: string;
  label: string;
  href: string;
  group: "main" | "bottom";
  availableInPhase: number;
  implemented: boolean;
  pillar?: "intelligence" | "development" | "automation";
}

export const NEXUS_NAV_ITEMS: readonly NavItemDefinition[] = [
  { id: "home", label: "Home", href: "/app", group: "main", availableInPhase: 1, implemented: true },
  { id: "intelligence", label: "Intelligence", href: "/app/intelligence", group: "main", availableInPhase: 2, implemented: true, pillar: "intelligence" },
  { id: "development", label: "Development", href: "/app/development", group: "main", availableInPhase: 3, implemented: false, pillar: "development" },
  { id: "design", label: "Design", href: "/app/design", group: "main", availableInPhase: 8, implemented: false },
  { id: "animation", label: "Animation", href: "/app/animation", group: "main", availableInPhase: 9, implemented: false },
  { id: "automation", label: "Automation", href: "/app/automation", group: "main", availableInPhase: 6, implemented: false, pillar: "automation" },
  { id: "tasks", label: "Tasks", href: "/app/tasks", group: "main", availableInPhase: 10, implemented: false },
  { id: "agents", label: "Agents", href: "/app/agents", group: "main", availableInPhase: 4, implemented: false },
  { id: "knowledge", label: "Knowledge", href: "/app/knowledge", group: "main", availableInPhase: 5, implemented: false },
  { id: "library", label: "Library", href: "/app/library", group: "main", availableInPhase: 5, implemented: false },
  { id: "integrations", label: "Integrations", href: "/app/integrations", group: "main", availableInPhase: 7, implemented: false },
  { id: "analytics", label: "Analytics", href: "/app/analytics", group: "main", availableInPhase: 10, implemented: false },
  { id: "settings", label: "Settings", href: "/app/settings", group: "bottom", availableInPhase: 1, implemented: true },
  { id: "help", label: "Help & Docs", href: "/app/help", group: "bottom", availableInPhase: 1, implemented: true },
  { id: "companion", label: "Companion", href: "/app/companion", group: "bottom", availableInPhase: 3, implemented: false },
];

export const WorkspaceMemberSummarySchema = z.object({
  id: z.string().uuid(),
  workspaceId: z.string().uuid(),
  userId: z.string(),
  name: z.string(),
  email: z.string().email(),
  role: WorkspaceRoleSchema,
  canUsePlatformCredentials: z.boolean(),
  createdAt: z.string(),
});
export type WorkspaceMemberSummaryDto = z.infer<typeof WorkspaceMemberSummarySchema>;

export const WorkspaceInvitationRoleSchema = z.enum(["admin", "member", "viewer"]);
export type WorkspaceInvitationRole = z.infer<typeof WorkspaceInvitationRoleSchema>;

export const CreateWorkspaceInvitationSchema = z.object({
  email: z.string().trim().email().max(320),
  role: WorkspaceInvitationRoleSchema.default("member"),
});

export const WorkspaceInvitationSummarySchema = z.object({
  id: z.string().uuid(),
  workspaceId: z.string().uuid(),
  email: z.string(),
  role: WorkspaceInvitationRoleSchema,
  invitedByUserId: z.string().nullable(),
  expiresAt: z.string(),
  acceptedAt: z.string().nullable(),
  revokedAt: z.string().nullable(),
  createdAt: z.string(),
});
export type WorkspaceInvitationSummaryDto = z.infer<typeof WorkspaceInvitationSummarySchema>;

export const AcceptWorkspaceInvitationSchema = z.object({
  token: z.string().trim().min(16).max(512),
});

export const UpdateWorkspaceMemberSchema = z
  .object({
    role: WorkspaceInvitationRoleSchema.optional(),
    canUsePlatformCredentials: z.boolean().optional(),
  })
  .refine(
    (d) => d.role !== undefined || d.canUsePlatformCredentials !== undefined,
    "At least one field (role or canUsePlatformCredentials) must be provided."
  );
