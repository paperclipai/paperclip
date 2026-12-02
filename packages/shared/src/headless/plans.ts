import { z } from "zod";
import { ISSUE_PRIORITIES } from "../constants.js";
import { normalizeIssueIdentifier } from "../issue-references.js";
import { exactChannelPathSchema, splitMessageIntoTitleAndDescription } from "./channels.js";
import { writableKvLabelsRecordSchema } from "./labels.js";
import { SCHEMA_REF_REGEX, schemaBlockSchema } from "./schemas.js";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PLAN_TASK_KEY_RE = /^[a-z0-9][a-z0-9_.-]{0,63}$/i;

export const planTaskNeedSchema = z.union([
  z.string().min(1),
  z.object({ key: z.string().min(1) }).strict(),
]);

export const PlanTaskInputSchema = z
  .object({
    key: z
      .string()
      .regex(PLAN_TASK_KEY_RE, "Task key must be alphanumeric with '.', '_', or '-'")
      .optional(),
    title: z.string().min(1).max(240).optional(),
    text: z.string().optional(),
    description: z.string().nullable().optional(),
    projectId: z.string().min(1).nullable().optional(),
    priority: z.enum(ISSUE_PRIORITIES).optional(),
    labels: writableKvLabelsRecordSchema.optional(),
    tagLabels: z.array(z.string().min(1).max(64)).optional(),
    needs: z.array(planTaskNeedSchema).optional(),
    for: z.string().min(1).optional(),
    assigneeAgentId: z.string().uuid().nullable().optional(),
    resultSchema: z
      .string()
      .refine((v) => SCHEMA_REF_REGEX.test(v.trim()), {
        message: "resultSchema must match <name>@<positive-integer>",
      })
      .optional(),
    board: z.boolean().optional(),
    blocks: z.array(schemaBlockSchema).optional(),
  })
  .strict()
  .superRefine((val, ctx) => {
    const hasTitle = Boolean(val.title && val.title.trim().length > 0);
    const hasText = Boolean(val.text && val.text.trim().length > 0);
    const hasDesc = Boolean(val.description && val.description.trim().length > 0);
    const hasBlocks = Boolean(val.blocks && val.blocks.length > 0);
    if (!hasTitle && !hasText && !hasDesc && !hasBlocks) {
      ctx.addIssue({
        code: "custom",
        message: "Each task must provide title, text, description, or blocks",
      });
    }
  });

export type PlanTaskInput = z.input<typeof PlanTaskInputSchema>;

export const BatchCreateIssuesSchema = z
  .object({
    channel: exactChannelPathSchema.optional(),
    projectId: z.string().min(1).nullable().optional(),
    board: z.boolean().optional(),
    idempotencyKey: z.string().min(1).max(255).optional(),
    tasks: z.array(PlanTaskInputSchema).min(1).max(200),
  })
  .strict();

export type BatchCreateIssuesInput = z.input<typeof BatchCreateIssuesSchema>;

export interface ResolvedPlanTask {
  index: number;
  key: string | null;
  title: string;
  description: string | null;
  projectId: string | null | undefined;
  priority: (typeof ISSUE_PRIORITIES)[number];
  labels: Record<string, string>;
  tagLabels: string[];
  localNeeds: string[];
  externalNeeds: string[];
  for?: string;
  assigneeAgentId?: string | null;
  resultSchema?: string;
  board?: boolean;
  blocks: z.infer<typeof schemaBlockSchema>[];
}

export type BatchPlanValidationErrorCode =
  | "validation_error"
  | "duplicate_task_key"
  | "unknown_dependency_key"
  | "cyclic_dependencies";

export interface BatchPlanValidationError {
  ok: false;
  code: BatchPlanValidationErrorCode;
  message: string;
  duplicateKeys?: string[];
  unknownDependencies?: Array<{ taskKey: string; dependency: string }>;
  cycleKeys?: string[];
}

export interface BatchPlanValidationSuccess {
  ok: true;
  channel?: string;
  projectId?: string | null;
  board?: boolean;
  idempotencyKey?: string;
  tasks: ResolvedPlanTask[];
}

export type BatchPlanValidationResult =
  | BatchPlanValidationSuccess
  | BatchPlanValidationError;

function isValidExternalIssueRef(value: string): boolean {
  const trimmed = value.trim();
  if (UUID_RE.test(trimmed)) return true;
  return normalizeIssueIdentifier(trimmed) !== null;
}

export function validateAndSortBatchPlan(
  rawInput: unknown,
): BatchPlanValidationResult {
  const parsedResult = BatchCreateIssuesSchema.safeParse(rawInput);
  if (!parsedResult.success) {
    return {
      ok: false,
      code: "validation_error",
      message: parsedResult.error.issues
        .map((issue) => `${issue.path.join(".") || "$"}: ${issue.message}`)
        .join("; "),
    };
  }

  const parsed = parsedResult.data;
  const keyToNodeIdx = new Map<string, number>();
  const duplicateKeys: string[] = [];

  for (let i = 0; i < parsed.tasks.length; i += 1) {
    const task = parsed.tasks[i]!;
    if (task.key) {
      if (keyToNodeIdx.has(task.key)) {
        if (!duplicateKeys.includes(task.key)) {
          duplicateKeys.push(task.key);
        }
      } else {
        keyToNodeIdx.set(task.key, i);
      }
    }
  }

  if (duplicateKeys.length > 0) {
    return {
      ok: false,
      code: "duplicate_task_key",
      message: `Duplicate task keys in plan: ${duplicateKeys.join(", ")}`,
      duplicateKeys,
    };
  }

  const adj: number[][] = Array.from({ length: parsed.tasks.length }, () => []);
  const indegree = new Array<number>(parsed.tasks.length).fill(0);
  const unknownDependencies: Array<{ taskKey: string; dependency: string }> = [];
  const localNeedsPerNode: string[][] = Array.from(
    { length: parsed.tasks.length },
    () => [],
  );
  const externalNeedsPerNode: string[][] = Array.from(
    { length: parsed.tasks.length },
    () => [],
  );

  for (let i = 0; i < parsed.tasks.length; i += 1) {
    const task = parsed.tasks[i]!;
    const taskLabel = task.key ?? `tasks[${i}]`;
    const seenDeps = new Set<string>();

    for (const rawNeed of task.needs ?? []) {
      const dep = typeof rawNeed === "string" ? rawNeed.trim() : rawNeed.key.trim();
      if (seenDeps.has(dep)) continue;
      seenDeps.add(dep);

      const targetIdx = keyToNodeIdx.get(dep);
      if (targetIdx !== undefined) {
        if (targetIdx === i) {
          return {
            ok: false,
            code: "cyclic_dependencies",
            message: `Task "${taskLabel}" cannot depend on itself`,
            cycleKeys: [taskLabel],
          };
        }
        adj[targetIdx]!.push(i);
        indegree[i] = (indegree[i] ?? 0) + 1;
        localNeedsPerNode[i]!.push(dep);
      } else if (isValidExternalIssueRef(dep)) {
        const normalizedExt = UUID_RE.test(dep)
          ? dep.toLowerCase()
          : normalizeIssueIdentifier(dep)!;
        externalNeedsPerNode[i]!.push(normalizedExt);
      } else {
        unknownDependencies.push({ taskKey: taskLabel, dependency: dep });
      }
    }
  }

  if (unknownDependencies.length > 0) {
    return {
      ok: false,
      code: "unknown_dependency_key",
      message: `Unknown dependency keys: ${unknownDependencies
        .map((d) => `${d.taskKey} -> ${d.dependency}`)
        .join(", ")}`,
      unknownDependencies,
    };
  }

  // Kahn's algorithm preserving original declaration order when ties occur
  const readyQueue: number[] = [];
  for (let i = 0; i < parsed.tasks.length; i += 1) {
    if (indegree[i] === 0) {
      readyQueue.push(i);
    }
  }

  const orderedIndices: number[] = [];
  while (readyQueue.length > 0) {
    readyQueue.sort((a, b) => a - b);
    const current = readyQueue.shift()!;
    orderedIndices.push(current);

    for (const neighbor of adj[current]!) {
      const nextDegree = (indegree[neighbor] ?? 0) - 1;
      indegree[neighbor] = nextDegree;
      if (nextDegree === 0) {
        readyQueue.push(neighbor);
      }
    }
  }

  if (orderedIndices.length < parsed.tasks.length) {
    const cycleKeys: string[] = [];
    for (let i = 0; i < parsed.tasks.length; i += 1) {
      if ((indegree[i] ?? 0) > 0) {
        cycleKeys.push(parsed.tasks[i]!.key ?? `tasks[${i}]`);
      }
    }
    return {
      ok: false,
      code: "cyclic_dependencies",
      message: `Cyclic dependencies detected among tasks: ${cycleKeys.join(", ")}`,
      cycleKeys,
    };
  }

  const resolvedTasks: ResolvedPlanTask[] = orderedIndices.map((idx) => {
    const task = parsed.tasks[idx]!;
    const rawBody = task.text ?? task.description ?? "";
    let title: string;
    let description: string | null;

    if (task.title && task.title.trim().length > 0) {
      title = task.title.trim();
      const bodyTrimmed = rawBody.trim();
      description = bodyTrimmed.length > 0 ? rawBody : null;
    } else {
      const fallback = task.blocks?.[0]
        ? `[${task.blocks[0].schema}@${task.blocks[0].version}]`
        : "Untitled task";
      const split = splitMessageIntoTitleAndDescription(rawBody, fallback);
      title = split.title;
      description = split.description;
    }

    const effectiveProjectId =
      task.projectId !== undefined ? task.projectId : parsed.projectId;

    return {
      index: idx,
      key: task.key ?? null,
      title,
      description,
      projectId: effectiveProjectId,
      priority: task.priority ?? "medium",
      labels: task.labels ?? {},
      tagLabels: task.tagLabels ?? [],
      localNeeds: localNeedsPerNode[idx]!,
      externalNeeds: externalNeedsPerNode[idx]!,
      for: task.for,
      assigneeAgentId: task.assigneeAgentId,
      resultSchema: task.resultSchema,
      board: task.board ?? parsed.board,
      blocks: task.blocks ?? [],
    };
  });

  return {
    ok: true,
    channel: parsed.channel,
    projectId: parsed.projectId,
    board: parsed.board,
    idempotencyKey: parsed.idempotencyKey,
    tasks: resolvedTasks,
  };
}
