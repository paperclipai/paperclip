import { z } from "zod";
import { PROJECT_STATUSES, PROJECT_ICON_NAMES } from "../constants.js";
import { envConfigSchema } from "./secret.js";
import { trustAuthorizationPolicySchema } from "./trust-policy.js";
import { PROJECT_ACCESS_SUBJECT_TYPES } from "../types/project.js";
import { objectWithoutDefaults } from "./partial.js";

export const projectDiscoverySchema = z.object({
  limit: z.number().int().min(1).max(50).default(50),
  cursor: z.string().uuid().transform(value => value.toLowerCase()).optional(),
}).strict();

const executionWorkspaceStrategySchema = z
  .object({
    type: z.enum(["project_primary", "git_worktree", "adapter_managed", "cloud_sandbox"]).optional(),
    baseRef: z.string().optional().nullable(),
    branchTemplate: z.string().optional().nullable(),
    worktreeParentDir: z.string().optional().nullable(),
    provisionCommand: z.string().optional().nullable(),
    runtimeProvisionCommand: z.string().optional().nullable(),
    teardownCommand: z.string().optional().nullable(),
  })
  .strict();

export const projectExecutionWorkspacePolicySchema = z
  .object({
    enabled: z.boolean(),
    sharedWorkspaceConcurrency: z.enum(["auto", "serialize", "allow"]).optional(),
    defaultMode: z.enum(["shared_workspace", "isolated_workspace", "operator_branch", "adapter_default"]).optional(),
    allowIssueOverride: z.boolean().optional(),
    environmentId: z.string().guid().optional().nullable(),
    storageProviderPluginId: z.string().uuid().optional().nullable(),
    workspaceStrategy: executionWorkspaceStrategySchema.optional().nullable(),
    workspaceRuntime: z.record(z.string(), z.unknown()).optional().nullable(),
    branchPolicy: z.record(z.string(), z.unknown()).optional().nullable(),
    pullRequestPolicy: z.record(z.string(), z.unknown()).optional().nullable(),
    runtimePolicy: z.record(z.string(), z.unknown()).optional().nullable(),
    cleanupPolicy: z.record(z.string(), z.unknown()).optional().nullable(),
    authorizationPolicy: trustAuthorizationPolicySchema.optional().nullable(),
  })
  .strict();

export const projectWorkspaceRuntimeConfigSchema = z.object({
  workspaceRuntime: z.record(z.string(), z.unknown()).optional().nullable(),
  desiredState: z.enum(["running", "stopped", "manual"]).optional().nullable(),
  serviceStates: z.record(z.string(), z.enum(["running", "stopped", "manual"])).optional().nullable(),
}).strict();

const projectWorkspaceSourceTypeSchema = z.enum(["local_path", "git_repo", "remote_managed", "non_git_path"]);
const projectWorkspaceVisibilitySchema = z.enum(["default", "advanced"]);

const FULL_FOLDER_PATH = /^\s*(?:\/|[A-Za-z]:[\\/]|\\\\)/;
const PAPERCLIP_CREATES_FOLDER = "If there is no existing folder or repository, omit workspace and Paperclip creates a folder for the work.";

const projectWorkspaceFolderSchema = z.string().min(1).refine(
  (value) => !hasText(value) || FULL_FOLDER_PATH.test(value),
  `Workspace cwd must be a full path to an existing folder. ${PAPERCLIP_CREATES_FOLDER}`,
);

const projectWorkspaceFields = {
  name: z.string().min(1).optional(),
  sourceType: projectWorkspaceSourceTypeSchema.optional(),
  cwd: projectWorkspaceFolderSchema.optional().nullable(),
  repoUrl: z.string().url().optional().nullable(),
  repoRef: z.string().optional().nullable(),
  defaultRef: z.string().optional().nullable(),
  visibility: projectWorkspaceVisibilitySchema.optional(),
  setupCommand: z.string().optional().nullable(),
  cleanupCommand: z.string().optional().nullable(),
  remoteProvider: z.string().optional().nullable(),
  remoteWorkspaceRef: z.string().optional().nullable(),
  sharedWorkspaceKey: z.string().optional().nullable(),
  metadata: z.record(z.string(), z.unknown()).optional().nullable(),
  runtimeConfig: projectWorkspaceRuntimeConfigSchema.optional().nullable(),
};

function hasText(value: unknown): boolean {
  return typeof value === "string" && value.trim().length > 0;
}

/** Whether a project workspace names somewhere to prepare a task from, by the same rule the create/update validators enforce. */
export function isProjectWorkspaceSourceConfigured(source: {
  sourceType?: unknown;
  cwd?: unknown;
  repoUrl?: unknown;
  remoteWorkspaceRef?: unknown;
}): boolean {
  if ((source.sourceType ?? "local_path") === "remote_managed") {
    return hasText(source.remoteWorkspaceRef) || hasText(source.repoUrl);
  }
  return hasText(source.cwd) || hasText(source.repoUrl);
}

function validateProjectWorkspace(value: Record<string, unknown>, ctx: z.RefinementCtx) {
  if (isProjectWorkspaceSourceConfigured(value)) return;
  if (value.sourceType === "remote_managed") {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: "Remote-managed workspace requires remoteWorkspaceRef or repoUrl.",
      path: ["remoteWorkspaceRef"],
    });
    return;
  }
  ctx.addIssue({
    code: z.ZodIssueCode.custom,
    message: `Workspace requires at least one of cwd or repoUrl. ${PAPERCLIP_CREATES_FOLDER}`,
    path: ["cwd"],
  });
}

export const createProjectWorkspaceSchema = z.object({
  ...projectWorkspaceFields,
  isPrimary: z.boolean().optional().default(false),
}).superRefine(validateProjectWorkspace);

export type CreateProjectWorkspace = z.infer<typeof createProjectWorkspaceSchema>;

export const updateProjectWorkspaceSchema = z.object({
  ...projectWorkspaceFields,
  isPrimary: z.boolean().optional(),
}).partial();

export type UpdateProjectWorkspace = z.infer<typeof updateProjectWorkspaceSchema>;

const projectFields = {
  /** @deprecated Use goalIds instead */
  goalId: z.string().guid().optional().nullable(),
  goalIds: z.array(z.string().guid()).optional(),
  name: z.string().min(1),
  description: z.string().optional().nullable(),
  visibility: z.enum(["open", "private"]).optional(),
  ownerTeamId: z.string().guid().optional().nullable(),
  status: z.enum(PROJECT_STATUSES).optional().default("backlog"),
  leadAgentId: z.string().guid().optional().nullable(),
  // PAP-749 task 1d: the project's decision owner (a user). `null` clears it.
  decisionOwnerUserId: z.string().min(1).optional().nullable(),
  targetDate: z.string().optional().nullable(),
  color: z.string().optional().nullable(),
  icon: z.enum(PROJECT_ICON_NAMES).optional().nullable(),
  env: envConfigSchema.optional().nullable(),
  executionWorkspacePolicy: projectExecutionWorkspacePolicySchema.optional().nullable(),
  archivedAt: z.string().datetime().optional().nullable(),
};

export const projectContextFileUploadSchema = z.object({
  assetId: z.string().uuid(),
  relativePath: z.string().trim().min(1).max(1000).optional().nullable(),
  title: z.string().trim().min(1).max(500).optional().nullable(),
}).strict();

export const projectContextArtifactLinkSchema = z.object({
  source: z.enum(["document", "attachment", "work_product"]),
  sourceId: z.string().uuid(),
  issueId: z.string().uuid(),
  title: z.string().trim().min(1).max(500).optional().nullable(),
  mediaKind: z.string().trim().min(1).max(64).optional().nullable(),
  href: z.string().trim().min(1).max(2000).optional().nullable(),
}).strict();

export const projectContextInputSchema = z.object({
  fileUploads: z.array(projectContextFileUploadSchema).max(200).optional(),
  chatIssueIds: z.array(z.string().uuid()).max(100).optional(),
  artifacts: z.array(projectContextArtifactLinkSchema).max(100).optional(),
}).strict();

export type ProjectContextFileUploadInput = z.infer<typeof projectContextFileUploadSchema>;
export type ProjectContextArtifactLinkInput = z.infer<typeof projectContextArtifactLinkSchema>;
export type ProjectContextInput = z.infer<typeof projectContextInputSchema>;

export const createProjectSchema = z.object({
  idempotencyKey: z.string().trim().min(1).max(255).optional(),
  ...projectFields,
  environmentId: z.string().guid().optional(),
  expectedStorageProviderPluginId: z.string().guid().nullable().optional(),
  workspace: createProjectWorkspaceSchema.optional(),
  gitAuthorizationGrantId: z.string().uuid().optional(),
  repositoryIds: z.array(z.string().regex(/^\d+$/)).optional(),
  defaultRepositoryId: z.string().regex(/^\d+$/).optional(),
  repositoryRefs: z.record(z.string().regex(/^\d+$/), z.string().trim().min(1).max(255)).optional(),
  repositoryUrls: z.array(z.string().url().max(2000)).max(100).optional(),
  context: projectContextInputSchema.optional(),
});

export type CreateProject = z.infer<typeof createProjectSchema>;

export const createProjectToolInputSchema = createProjectSchema.extend({
  idempotencyKey: z.string().min(1).max(255),
});

export function createProjectToolInputJsonSchema(): Record<string, unknown> {
  return z.toJSONSchema(createProjectToolInputSchema) as Record<string, unknown>;
}

export const updateProjectSchema = objectWithoutDefaults(
  z.object(projectFields),
).partial();

export type UpdateProject = z.infer<typeof updateProjectSchema>;

export const addProjectAccessMemberSchema = z.object({
  subjectType: z.enum(PROJECT_ACCESS_SUBJECT_TYPES),
  subjectId: z.string().min(1),
});

export const projectChatTimelineQuerySchema = z.object({
  cursor: z.string().max(1000).optional(),
  limit: z.coerce.number().int().min(1).max(100).optional(),
}).strict();

export const createProjectChatMessageSchema = z.object({
  body: z.string().trim().min(1).max(50_000),
  clientRequestId: z.string().trim().min(1).max(200),
}).strict();

export type CreateProjectChatMessage = z.infer<typeof createProjectChatMessageSchema>;

export type AddProjectAccessMember = z.infer<typeof addProjectAccessMemberSchema>;

export type ProjectExecutionWorkspacePolicy = z.infer<typeof projectExecutionWorkspacePolicySchema>;
