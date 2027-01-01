import { z } from "zod";
import { workspaceProviderBindingSchema } from "@paperclipai/shared/workspace-provider";

const recoveryFile = z.object({
  path: z.string().min(1),
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
  byteSize: z.number().int().positive(),
}).strict();
export const freshWorkspaceSchema = z.object({
  attemptId: z.string().uuid(),
  sourceRunId: z.string().uuid(),
  previousWorkspaceId: z.string().uuid().nullable(),
  recoverySnapshots: z.array(z.object({
    operationId: z.string().uuid(), sourceRunId: z.string().uuid(),
    archive: recoveryFile, manifest: recoveryFile,
  }).strict()),
}).strict();
export type PluginFreshWorkspace = z.infer<typeof freshWorkspaceSchema>;

const sha = z.string().regex(/^[a-f0-9]{40,64}$/);
export const workspaceRecoveryPullRequestSchema = z.object({
  number: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  headSha: z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/),
}).strict();
export type PluginWorkspaceRecoveryPullRequest = z.infer<typeof workspaceRecoveryPullRequestSchema>;
const destinationRef = z.string().max(266).regex(/^refs\/heads\/[^\x00-\x20\x7f~^:?*\[\]\\]+$/)
  .refine(ref => !ref.includes("..") && !ref.includes("@{") && !ref.endsWith(".") && !ref.endsWith("/")
    && ref.split("/").every(part => part && !part.startsWith(".") && !part.endsWith(".lock")));
export const workspaceProviderOperationSchema = z.discriminatedUnion("kind", [
  z
    .object({
      kind: z.literal("prepare"),
      source: z
        .object({
          id: z.string().uuid(),
          revision: z.string().min(1).max(256),
          repoUrl: z.string().url().nullable(),
          repoRef: z.string().nullable(),
          defaultRef: z.string().nullable(),
        })
        .strict(),
      mode: z.enum([
        "shared_workspace",
        "isolated_workspace",
        "operator_branch",
      ]),
      strategy: z.enum(["project_primary", "git_worktree"]),
      branchName: z.string().min(1).max(256).nullable(),
      branchMode: z.enum(["create", "existing"]).optional(),
      baseRef: z.string().nullable(),
      existing: workspaceProviderBindingSchema.nullable(),
      fresh: freshWorkspaceSchema.optional(),
      verifyExisting: z.literal(true).optional(),
    })
    .strict(),
  // Verify the retained workspace and flush run writes. This does not certify
  // remote recoverability or authorize removal; dirty work is valid output.
  z.object({ kind: z.literal("finalize"), binding: workspaceProviderBindingSchema }).strict(),
  z
    .object({
      kind: z.literal("inspect"),
      binding: workspaceProviderBindingSchema,
      recoveryPullRequest: workspaceRecoveryPullRequestSchema.optional(),
    })
    .strict(),
  z
    .object({
      kind: z.literal("remove"),
      binding: workspaceProviderBindingSchema.nullable(),
      expectedHeadSha: sha.nullable(),
      recoveryPullRequest: workspaceRecoveryPullRequestSchema.optional(),
    })
    .strict(),
]);
export const workspaceProviderResultSchema = z.discriminatedUnion("kind", [
  z
    .object({
      kind: z.literal("prepared"),
      binding: workspaceProviderBindingSchema,
      branchName: z.string().min(1).max(256).nullable(),
      baseSha: sha.nullable(),
      destinationRef: destinationRef.nullable().optional(),
      created: z.boolean(),
      branchCreatedByRuntime: z.boolean(),
    })
    .strict(),
  z
    .object({
      kind: z.literal("inspection"),
      headSha: sha.nullable(),
      branchName: z.string().nullable(),
      hasDirtyTrackedFiles: z.boolean(),
      hasUntrackedFiles: z.boolean(),
      hasLocalOnlyData: z.boolean(),
      isMergedIntoBase: z.boolean().nullable(),
      remotelyRecoverable: z.boolean().nullable(),
    })
    .strict(),
  // Return only after retained files are durable and their identity is verified.
  z.object({ kind: z.literal("finalized"), headSha: sha.nullable(), branchName: z.string().nullable() }).strict(),
  // Return only after removal is confirmed. Busy, failed and uncertain operations must throw.
  z.object({ kind: z.literal("removed") }).strict(),
]);
export type PluginWorkspaceOperation = z.infer<
  typeof workspaceProviderOperationSchema
>;
export type PluginWorkspaceResult = z.infer<
  typeof workspaceProviderResultSchema
>;
export const pluginWorkspaceParamsSchema = z
  .object({
    pluginId: z.string().uuid(),
    companyId: z.string().uuid(),
    projectId: z.string().uuid(),
    executionWorkspaceId: z.string().uuid(),
    /** Stable across ambiguous retries; reconcile before repeating effects. */
    operationId: z.string().min(1).max(256),
    generation: z.number().int().nonnegative(),
    deadline: z.string().datetime(),
    runId: z.string().uuid().nullable(),
    agentId: z.string().uuid().nullable(),
    /** Placement selected by Core for workspace work on the run's Launcher. */
    taskLease: z.object({
      environmentId: z.string().uuid(),
      driverKey: z.string().min(1).max(128),
      providerLeaseId: z.string().min(1).max(1024),
    }).strict().optional(),
    /**
     * The run's selected environment, sent only when it is an environment driver
     * of this same plugin and the provider declares
     * `workspaceProvider.workspaceEnvironmentVersion: 1`. `config` is that
     * environment's driver config, exactly as the driver's acquire receives it.
     * It is not part of the operation identity.
     */
    environment: z.object({
      id: z.string().uuid(),
      driverKey: z.string().min(1).max(128),
      config: z.record(z.string(), z.unknown()),
    }).strict().optional(),
    operation: workspaceProviderOperationSchema,
  })
  .strict();
/** Finalization receives the originating run/agent context; maintenance remains agent-independent. */
export type PluginWorkspaceParams = z.infer<typeof pluginWorkspaceParamsSchema>;

export const pluginWorkspacePrepareParamsSchema = pluginWorkspaceParamsSchema.extend({
  phase: z.enum(["submit", "poll"]),
}).refine((input) => input.operation.kind === "prepare");
export type PluginWorkspacePrepareParams = z.infer<typeof pluginWorkspacePrepareParamsSchema>;

export type PluginWorkspacePrepareResult =
  | { kind: "unsupported" }
  | { kind: "pending"; deadline: string }
  | Extract<PluginWorkspaceResult, { kind: "prepared" }>;

export function parseWorkspacePrepareResult(
  params: PluginWorkspacePrepareParams,
  value: unknown,
): PluginWorkspacePrepareResult {
  const result = z.discriminatedUnion("kind", [
    z.object({ kind: z.literal("unsupported") }).strict(),
    z.object({ kind: z.literal("pending"), deadline: z.string().datetime() }).strict(),
  ]).safeParse(value);
  if (result.success) {
    if (result.data.kind === "unsupported" && params.phase !== "submit")
      throw new Error("Workspace provider withdrew asynchronous preparation");
    return result.data;
  }
  const prepared = parseWorkspaceProviderResult(params, value);
  if (prepared.kind !== "prepared") throw new Error("Workspace provider returned the wrong preparation result");
  return prepared;
}

export function parseWorkspaceProviderResult(
  params: PluginWorkspaceParams,
  value: unknown,
): PluginWorkspaceResult {
  const result = workspaceProviderResultSchema.parse(value);
  const expected =
    params.operation.kind === "prepare"
      ? "prepared"
      : params.operation.kind === "inspect"
        ? "inspection"
        : params.operation.kind === "finalize" ? "finalized" : "removed";
  if (result.kind !== expected)
    throw new Error("Workspace provider returned the wrong operation result");
  if (
    result.kind === "prepared" &&
    (result.binding.pluginId !== params.pluginId ||
      result.binding.executionWorkspaceId !== params.executionWorkspaceId ||
      result.binding.projectId !== params.projectId ||
      result.binding.projectWorkspaceId !==
        (params.operation.kind === "prepare"
          ? params.operation.source.id
          : undefined) ||
      result.binding.sourceRevision !==
        (params.operation.kind === "prepare"
          ? params.operation.source.revision
          : undefined))
  ) {
    throw new Error("Workspace provider returned a different source binding");
  }
  if (
    result.kind === "prepared" &&
    params.operation.kind === "prepare" &&
    params.operation.branchName &&
    result.branchName !== params.operation.branchName
  ) {
    throw new Error("Workspace provider returned a different branch");
  }
  return result;
}
