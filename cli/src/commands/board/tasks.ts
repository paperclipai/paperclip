import { spawn, type ChildProcess } from "node:child_process";
import pc from "picocolors";
import type { Command } from "commander";
import { ISSUE_PRIORITIES, type IssuePriority, type IssueStatus } from "@paperclipai/shared";
import {
  CHANNEL_PATH_REGEX,
  CLAIMABLE_TASK_STATUSES,
  parseDurationMs,
  PaperclipError,
  TASK_CLAIM_ASSIGNEE_MODES,
  type BatchCreateIssuesResult,
  type ClaimableTaskStatus,
  type HeadlessIssueView,
  type PlanTaskInput,
  type TaskClaimAssigneeMode,
  type TaskClaimView,
  type ThreadDetailView,
} from "@paperclipai/shared/sdk";
import { registerTaskWorkflowCommands } from "./tasks-workflows.js";
import {
  addBoardClientOptions,
  collectOption,
  handleBoardError,
  isScriptOutput,
  parseJsonArg,
  parseLabelsList,
  readTextInput,
  resolveBoardClient,
  splitCsvValues,
  type BoardCommonOptions,
  type ResolvedBoardClient,
} from "./client.js";
import {
  deleteClaimRecord,
  findClaimRecord,
  resolveClaimCredentials,
  saveClaimRecord,
} from "./store.js";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ISSUE_ID_RE = /^[A-Z][A-Z0-9]*-\d+$/i;

interface TasksListOptions extends BoardCommonOptions {
  state?: string[];
  status?: string[];
  label?: string[];
  assignee?: string;
  project?: string;
  ready?: boolean;
  channel?: string;
  limit?: number;
}

interface TasksCreateOptions extends BoardCommonOptions {
  title?: string;
  project?: string;
  file?: string;
  needs?: string[];
  for?: string;
  priority?: string;
  label?: string[];
  board?: boolean;
  resultSchema?: string;
  claim?: boolean;
  idempotencyKey?: string;
}

interface TasksClaimOptions extends BoardCommonOptions {
  ready?: string | boolean;
  channel?: string;
  label?: string[];
  project?: string;
  status?: string[];
  assignee?: string;
  mine?: boolean;
  lease?: string;
  wait?: string;
  includeUntrusted?: boolean;
}

interface TasksRunOptions extends TasksClaimOptions {
  result?: string;
  requeueOnError?: boolean;
}

interface TasksRenewOptions extends BoardCommonOptions {
  lease?: string;
}

interface TasksReleaseOptions extends BoardCommonOptions {
  comment?: string;
  message?: string;
  channel?: string;
  label?: string[];
  unset?: string[];
  status?: string;
}

interface TasksCompleteOptions extends BoardCommonOptions {
  message?: string;
  comment?: string;
  data?: string;
  pr?: string;
  attach?: string[];
  resultSchema?: string;
}

interface TasksFailOptions extends BoardCommonOptions {
  reason?: string;
  message?: string;
  requeue?: boolean;
}

interface TasksBlockOptions extends BoardCommonOptions {
  reason?: string;
  message?: string;
  needs?: string[];
}

function isIssueRef(value: string): boolean {
  const trimmed = value.trim();
  return UUID_RE.test(trimmed) || ISSUE_ID_RE.test(trimmed);
}

function isValidChannelRef(value: string): boolean {
  const trimmed = value.trim().replace(/^#/, "").toLowerCase();
  return CHANNEL_PATH_REGEX.test(trimmed);
}

function validatePriority(raw?: string): IssuePriority | undefined {
  if (!raw) return undefined;
  if (!ISSUE_PRIORITIES.includes(raw as IssuePriority)) {
    throw new Error(`Invalid priority "${raw}": expected one of ${ISSUE_PRIORITIES.join(", ")}`);
  }
  return raw as IssuePriority;
}

function parsePlanJsonPayload(rawText: string): {
  isPlan: true;
  channel?: string;
  projectId?: string | null;
  board?: boolean;
  idempotencyKey?: string;
  tasks: PlanTaskInput[];
} | { isPlan: false } {
  const trimmed = rawText.trim();
  if (!trimmed.startsWith("{") && !trimmed.startsWith("[")) {
    return { isPlan: false };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return { isPlan: false };
  }
  if (Array.isArray(parsed)) {
    return { isPlan: true, tasks: parsed as PlanTaskInput[] };
  }
  if (typeof parsed === "object" && parsed !== null && Array.isArray((parsed as Record<string, unknown>).tasks)) {
    const obj = parsed as Record<string, unknown>;
    return {
      isPlan: true,
      channel: typeof obj.channel === "string" ? obj.channel : undefined,
      projectId:
        obj.projectId === null || typeof obj.projectId === "string"
          ? (obj.projectId as string | null)
          : undefined,
      board: typeof obj.board === "boolean" ? obj.board : undefined,
      idempotencyKey: typeof obj.idempotencyKey === "string" ? obj.idempotencyKey : undefined,
      tasks: obj.tasks as PlanTaskInput[],
    };
  }
  return { isPlan: false };
}

function formatTaskListLine(task: HeadlessIssueView): string {
  const ch = task.channel ? `#${task.channel}` : "board";
  const pri = task.priority !== "medium" ? ` (${task.priority})` : "";
  const owner = task.claimHolderProfile
    ? `claimed:${task.claimHolderProfile}`
    : task.assigneeAgentId
      ? `agent:${task.assigneeAgentId.slice(0, 8)}`
      : "ready-pool";
  const labelParts = Object.entries(task.kvLabels).map(([k, v]) =>
    v === "" ? `#${k}` : `${k}=${v}`,
  );
  const labelStr = labelParts.length > 0 ? pc.dim(` [${labelParts.join(" ")}]`) : "";
  return `  ${pc.cyan(task.identifier)}  [${task.status}]${pri}  ${task.title}  ${pc.dim(`(${ch}, ${owner})`)}${labelStr}`;
}

function getRootRawArgs(cmd: Command): string[] {
  let curr: Command | null = cmd;
  while (curr?.parent) {
    curr = curr.parent;
  }
  const raw = (curr as (Command & { rawArgs?: string[] }) | null)?.rawArgs;
  return Array.isArray(raw) && raw.length > 0 ? raw : process.argv;
}

export function extractRunArgs(
  positionalArgs: string[],
  rawArgs: string[],
  hasReadyFlag: boolean,
): { id: string | undefined; cmd: string[] } {
  const dashDashIdx = rawArgs.indexOf("--");
  if (dashDashIdx !== -1) {
    const afterDash = rawArgs.slice(dashDashIdx + 1);
    const beforeCount = positionalArgs.length - afterDash.length;
    const id = beforeCount > 0 ? positionalArgs[0] : undefined;
    return { id, cmd: afterDash };
  }

  if (positionalArgs.length === 0) {
    return { id: undefined, cmd: [] };
  }
  if (hasReadyFlag) {
    return { id: undefined, cmd: positionalArgs };
  }
  const [first, ...rest] = positionalArgs;
  if (first && isIssueRef(first) && rest.length > 0) {
    return { id: first, cmd: rest };
  }
  return { id: undefined, cmd: positionalArgs };
}

async function performClaim(
  resolved: ResolvedBoardClient,
  id: string | undefined,
  opts: TasksClaimOptions,
) {
  const readyChannel =
    opts.channel?.trim() ||
    (typeof opts.ready === "string" ? opts.ready : undefined);
  const isPoolClaim = Boolean(opts.ready || opts.channel);
  if (!id && !isPoolClaim) {
    throw new Error("Specify a task <id>, pass --ready [channel], or pass --channel <channel>.");
  }
  if (id && isPoolClaim) {
    throw new Error("Pass either a specific task <id> or --ready/--channel, not both.");
  }

  const claimStatuses = splitCsvValues(opts.status);
  for (const s of claimStatuses) {
    if (!CLAIMABLE_TASK_STATUSES.includes(s as ClaimableTaskStatus)) {
      throw new Error(
        `Invalid claim --status "${s}": expected one of ${CLAIMABLE_TASK_STATUSES.join(", ")}`,
      );
    }
  }
  const rawAssignee = opts.mine ? "me" : opts.assignee?.trim().toLowerCase();
  if (
    rawAssignee !== undefined &&
    !TASK_CLAIM_ASSIGNEE_MODES.includes(rawAssignee as TaskClaimAssigneeMode)
  ) {
    throw new Error(
      `Invalid --assignee "${opts.assignee}": expected one of ${TASK_CLAIM_ASSIGNEE_MODES.join(", ")}`,
    );
  }

  const claim = await resolved.client.tasks.claim(
    id ?? {
      ready: true,
      ...(readyChannel ? { channel: readyChannel } : {}),
      ...(opts.project ? { projectId: opts.project } : {}),
      ...(opts.label && opts.label.length > 0 ? { label: opts.label } : {}),
      ...(claimStatuses.length > 0 ? { statuses: claimStatuses as ClaimableTaskStatus[] } : {}),
      ...(rawAssignee ? { assignee: rawAssignee as TaskClaimAssigneeMode } : {}),
      ...(opts.lease ? { lease: opts.lease } : {}),
      ...(opts.wait ? { wait: opts.wait } : {}),
      ...(opts.includeUntrusted ? { includeUntrusted: true } : {}),
    },
    id
      ? {
          ...(claimStatuses.length > 0 ? { statuses: claimStatuses as ClaimableTaskStatus[] } : {}),
          ...(opts.lease ? { lease: opts.lease } : {}),
          ...(opts.wait ? { wait: opts.wait } : {}),
        }
      : undefined,
  );

  if (claim) {
    saveClaimRecord({
      companyId: claim.task.companyId,
      issueId: claim.task.id,
      identifier: claim.task.identifier,
      claimToken: claim.claimToken,
      claimEpoch: claim.claimEpoch,
      leaseExpiresAt: claim.leaseExpiresAt,
      profile: resolved.profile,
      updatedAt: new Date().toISOString(),
    });
  }
  return claim;
}

export interface TasksRunDependencies {
  spawnProcess?: typeof spawn;
  killGraceMs?: number;
}

export async function executeTasksRun(
  resolved: ResolvedBoardClient,
  id: string | undefined,
  cmd: string[],
  opts: TasksRunOptions,
  deps: TasksRunDependencies = {},
): Promise<number> {
  if (cmd.length === 0) {
    throw new Error("No command specified. Usage: pc tasks run [id] -- <command...>");
  }

  const claimed = await performClaim(resolved, id, opts);
  if (!claimed) {
    if (resolved.json) {
      console.error(
        JSON.stringify({
          error: "timeout",
          reason: "timeout",
          message: "No ready task available before timeout",
        }),
      );
    } else {
      console.error(pc.yellow("No ready task available."));
    }
    return 1;
  }

  const spawnImpl = deps.spawnProcess ?? spawn;
  const killGraceMs = deps.killGraceMs ?? 5_000;

  let currentToken = claimed.claimToken;
  let currentEpoch = claimed.claimEpoch;
  const grantedLeaseMs = Number.isFinite(Date.parse(claimed.leaseExpiresAt))
    ? Date.parse(claimed.leaseExpiresAt) - Date.now()
    : Number.NaN;
  const requestedLeaseMs = opts.lease
    ? Math.max(100, parseDurationMs(opts.lease))
    : Number.NaN;
  const leaseMs =
    Number.isFinite(grantedLeaseMs) && grantedLeaseMs > 0
      ? grantedLeaseMs
      : Number.isFinite(requestedLeaseMs)
        ? requestedLeaseMs
        : 300_000;
  const renewIntervalMs = Math.max(50, Math.floor(leaseMs / 3));

  const childEnv: NodeJS.ProcessEnv = {
    ...process.env,
    PAPERCLIP_TASK_ID: claimed.task.identifier,
    PAPERCLIP_ISSUE_UUID: claimed.task.id,
    PAPERCLIP_CLAIM_TOKEN: claimed.claimToken,
    PAPERCLIP_CLAIM_EPOCH: String(claimed.claimEpoch),
    PAPERCLIP_API_URL: resolved.apiBase,
    PAPERCLIP_COMPANY_ID: claimed.task.companyId,
    ...(resolved.apiKey ? { PAPERCLIP_API_KEY: resolved.apiKey } : {}),
    PAPERCLIP_PROFILE: resolved.profile ?? "",
  };

  const child: ChildProcess = spawnImpl(cmd[0]!, cmd.slice(1), {
    stdio: "inherit",
    shell: false,
    env: childEnv,
  });

  let lostClaim = false;
  let settledByChild = false;
  let receivedSignal: NodeJS.Signals | null = null;
  let killEscalationTimer: NodeJS.Timeout | null = null;
  let renewInFlight = false;

  const terminateChild = (sig: NodeJS.Signals) => {
    try {
      child.kill(sig);
    } catch {
      // Child already exited
    }
    if (!killEscalationTimer) {
      killEscalationTimer = setTimeout(() => {
        try {
          child.kill("SIGKILL");
        } catch {
          // Child already exited
        }
      }, killGraceMs);
      killEscalationTimer.unref?.();
    }
  };

  const renewTimer = setInterval(async () => {
    if (renewInFlight || lostClaim || settledByChild || receivedSignal) return;
    renewInFlight = true;
    try {
      const renewed = await resolved.requestJson<TaskClaimView>(
        `/api/issues/${encodeURIComponent(claimed.task.id)}/claim/renew`,
        {
          method: "POST",
          headers: { "x-paperclip-claim-token": currentToken },
          body: JSON.stringify({
            claimToken: currentToken,
            claimEpoch: currentEpoch,
            leaseSec: Math.max(1, Math.round(leaseMs / 1000)),
          }),
        },
      );
      currentToken = renewed.claimToken;
      currentEpoch = renewed.claimEpoch;
      saveClaimRecord({
        companyId: claimed.task.companyId,
        issueId: claimed.task.id,
        identifier: claimed.task.identifier,
        claimToken: renewed.claimToken,
        claimEpoch: renewed.claimEpoch,
        leaseExpiresAt: renewed.leaseExpiresAt,
        profile: resolved.profile,
        updatedAt: new Date().toISOString(),
      });
    } catch (err) {
      if (err instanceof PaperclipError && err.status === 409 && err.code === "claim_lost") {
        // Distinguish self-settlement by child from genuine lease loss/takeover
        let childAlreadySettled = false;
        try {
          const detail = await resolved.requestJson<ThreadDetailView | HeadlessIssueView>(
            `/api/issues/${encodeURIComponent(claimed.task.id)}?view=thread`,
            { method: "GET" },
          );
          const issue = "issue" in detail ? detail.issue : detail;
          const interactions = "interactions" in detail ? detail.interactions : [];
          const hasPendingInteraction = interactions.some(
            (item) => item.status === "pending",
          );
          if (
            (issue.status === "done" && issue.claimEpoch === currentEpoch) ||
            ((issue.status === "blocked" || issue.status === "in_review") &&
              hasPendingInteraction)
          ) {
            childAlreadySettled = true;
          }
        } catch {
          // If check fails, treat conservatively as claim_lost
        }

        if (childAlreadySettled) {
          settledByChild = true;
          clearInterval(renewTimer);
        } else {
          lostClaim = true;
          clearInterval(renewTimer);
          console.error(pc.red(`Claim lost on ${claimed.task.identifier}; terminating child process.`));
          terminateChild("SIGTERM");
        }
      }
    } finally {
      renewInFlight = false;
    }
  }, renewIntervalMs);
  renewTimer.unref?.();

  const onSigInt = () => {
    receivedSignal = "SIGINT";
    terminateChild("SIGINT");
  };
  const onSigTerm = () => {
    receivedSignal = "SIGTERM";
    terminateChild("SIGTERM");
  };
  process.on("SIGINT", onSigInt);
  process.on("SIGTERM", onSigTerm);

  const exitResult = await new Promise<{ code: number | null; signal: NodeJS.Signals | null; error?: Error }>(
    (resolve) => {
      child.once("error", (err) => resolve({ code: 1, signal: null, error: err }));
      child.once("close", (code, signal) => resolve({ code, signal }));
    },
  );

  clearInterval(renewTimer);
  if (killEscalationTimer) clearTimeout(killEscalationTimer);
  process.removeListener("SIGINT", onSigInt);
  process.removeListener("SIGTERM", onSigTerm);

  if (exitResult.error) {
    try {
      await resolved.requestJson(`/api/issues/${encodeURIComponent(claimed.task.id)}/claim/release`, {
        method: "POST",
        headers: { "x-paperclip-claim-token": currentToken },
        body: JSON.stringify({
          claimToken: currentToken,
          claimEpoch: currentEpoch,
          comment: `Failed to spawn command: ${exitResult.error.message}`,
        }),
      });
    } catch {
      // ignore release failure
    }
    deleteClaimRecord(claimed.task.companyId, claimed.task.id);
    throw exitResult.error;
  }

  if (lostClaim) {
    deleteClaimRecord(claimed.task.companyId, claimed.task.id);
    return 1;
  }

  if (receivedSignal) {
    try {
      await resolved.requestJson(`/api/issues/${encodeURIComponent(claimed.task.id)}/claim/release`, {
        method: "POST",
        headers: { "x-paperclip-claim-token": currentToken },
        body: JSON.stringify({
          claimToken: currentToken,
          claimEpoch: currentEpoch,
          comment: `Released on ${receivedSignal}`,
        }),
      });
    } catch {
      // May already have been settled
    }
    deleteClaimRecord(claimed.task.companyId, claimed.task.id);
    return receivedSignal === "SIGINT" ? 130 : 143;
  }

  // Check whether the child settled the task itself (complete/ask/confirm/block/release)
  let alreadySettled = settledByChild || !findClaimRecord(claimed.task.companyId, claimed.task.id);
  if (!alreadySettled) {
    try {
      const detail = await resolved.requestJson<ThreadDetailView | HeadlessIssueView>(
        `/api/issues/${encodeURIComponent(claimed.task.id)}?view=thread`,
        { method: "GET" },
      );
      const issue = "issue" in detail ? detail.issue : detail;
      if (issue.status !== "in_progress" || issue.claimEpoch !== currentEpoch) {
        alreadySettled = true;
      }
    } catch {
      // Proceed to settle
    }
  }

  const childCode = exitResult.code ?? (exitResult.signal ? 1 : 0);

  if (alreadySettled) {
    deleteClaimRecord(claimed.task.companyId, claimed.task.id);
    return childCode;
  }

  if (childCode === 0) {
    await resolved.requestJson<HeadlessIssueView>(
      `/api/issues/${encodeURIComponent(claimed.task.id)}/claim/complete`,
      {
        method: "POST",
        headers: { "x-paperclip-claim-token": currentToken },
        body: JSON.stringify({
          claimToken: currentToken,
          claimEpoch: currentEpoch,
          ...(opts.result !== undefined ? { message: opts.result } : {}),
        }),
      },
    );
    deleteClaimRecord(claimed.task.companyId, claimed.task.id);
    return 0;
  }

  try {
    await resolved.requestJson<HeadlessIssueView>(
      `/api/issues/${encodeURIComponent(claimed.task.id)}/claim/fail`,
      {
        method: "POST",
        headers: { "x-paperclip-claim-token": currentToken },
        body: JSON.stringify({
          claimToken: currentToken,
          claimEpoch: currentEpoch,
          reason: `Command exited with code ${childCode}`,
          requeue: Boolean(opts.requeueOnError),
        }),
      },
    );
  } finally {
    deleteClaimRecord(claimed.task.companyId, claimed.task.id);
  }
  return childCode;
}

async function runTasksListAction(
  channelArg: string | undefined,
  opts: TasksListOptions,
): Promise<void> {
  try {
    const resolved = resolveBoardClient(opts);
    const states = splitCsvValues([...(opts.state ?? []), ...(opts.status ?? [])]) as IssueStatus[];
    const effectiveChannel = opts.channel ?? channelArg;
    const res = await resolved.client.tasks.list({
      ...(effectiveChannel ? { channel: effectiveChannel } : {}),
      ...(states.length > 0 ? { status: states } : {}),
      ...(opts.label && opts.label.length > 0 ? { label: opts.label } : {}),
      ...(opts.assignee ? { assignee: opts.assignee } : {}),
      ...(opts.project ? { project: opts.project } : {}),
      ...(opts.ready ? { ready: true } : {}),
      ...(opts.limit !== undefined && Number.isFinite(opts.limit) ? { limit: opts.limit } : {}),
    });

    const items =
      states.length === 0 && !opts.ready
        ? res.items.filter((t) => t.status !== "done" && t.status !== "cancelled" && !t.isPassivePost)
        : res.items;

    if (resolved.json) {
      console.log(JSON.stringify({ items, cursor: res.cursor }, null, 2));
      return;
    }
    if (items.length === 0) {
      console.log(pc.dim("(no matching tasks)"));
    } else {
      for (const task of items) {
        console.log(formatTaskListLine(task));
      }
    }
    if (process.stdout.isTTY && !resolved.quiet) {
      console.log(pc.dim(`cursor: ${res.cursor}`));
    }
  } catch (err) {
    handleBoardError(err, opts);
  }
}

function attachTasksListOptions(cmd: Command): Command {
  return addBoardClientOptions(
    cmd
      .argument("[channel]", "Optional channel path (e.g. build/ or build/auth)")
      .option("--channel <path>", "Filter by channel path")
      .option("--state <status>", "Filter by task status (repeatable or comma-separated)", collectOption, [])
      .option("--status <status>", "Alias for --state", collectOption, [])
      .option("--label <expr>", "Filter by label expression (repeatable)", collectOption, [])
      .option("--assignee <name>", "Filter by assignee agent")
      .option("--project <id-or-slug>", "Filter by project ID or slug")
      .option("--ready", "Only show ready unassigned unblocked pool tasks")
      .option("-n, --limit <n>", "Maximum number of tasks", (val) => Number.parseInt(val, 10))
      .action(runTasksListAction),
  );
}

export function registerBoardTaskCommands(program: Command): void {
  const tasksCmd = program
    .command("tasks")
    .description("List, create, claim, run, and settle pooled tasks");

  attachTasksListOptions(tasksCmd);
  attachTasksListOptions(
    tasksCmd.command("list").description("List pooled and channel tasks"),
  );

  addBoardClientOptions(
    tasksCmd
      .command("create")
      .description("Create a queued task, promote a backlog post, or submit a plan.json DAG")
      .argument("[channelOrId]", "Channel path or existing post ID (PAP-89)")
      .argument("[text...]", "Task text or title")
      .option("--title <text>", "Explicit task title")
      .option("--project <id-or-slug>", "Project ID or slug")
      .option("--file <path>", "Read plan.json DAG or task body from file (or '-' for stdin)")
      .option("--needs <id>", "Blocker issue ID/identifier or key (repeatable or comma-separated)", collectOption, [])
      .option("--for <agentOrRole>", "Target agent or role")
      .option("--priority <level>", "Priority (critical, high, medium, low)")
      .option("--label <k=v>", "Set label(s) (repeatable)", collectOption, [])
      .option("--board", "Surface task on the main Tasks board (scope=board)")
      .option("--result-schema <ref>", "Require structured result matching <name>@<version> on completion")
      .option("--claim", "Immediately claim the created task")
      .option("--idempotency-key <key>", "Idempotency key for safe retries")
      .action(async (channelOrId: string | undefined, textParts: string[], opts: TasksCreateOptions) => {
        try {
          const resolved = resolveBoardClient(opts);
          const priority = validatePriority(opts.priority);
          const { kvLabels, tagLabels } = parseLabelsList(opts.label);
          const needs = splitCsvValues(opts.needs);
          const fileContent = opts.file !== undefined ? readTextInput(undefined, opts.file) : undefined;

          if (fileContent !== undefined) {
            const maybePlan = parsePlanJsonPayload(fileContent);
            if (maybePlan.isPlan) {
              const targetChannel =
                channelOrId && isValidChannelRef(channelOrId)
                  ? channelOrId.replace(/^#/, "")
                  : maybePlan.channel;
              const effectiveProject = opts.project ?? maybePlan.projectId;
              const effectiveBoard = opts.board ?? maybePlan.board ?? (!targetChannel && effectiveProject ? true : undefined);
              const effectiveIdemp = opts.idempotencyKey ?? maybePlan.idempotencyKey;

              const companyId = await resolved.resolveCompanyId();
              const batchResult = await resolved.requestJson<BatchCreateIssuesResult>(
                `/api/companies/${encodeURIComponent(companyId)}/issues/batch`,
                {
                  method: "POST",
                  body: JSON.stringify({
                    ...(targetChannel ? { channel: targetChannel } : {}),
                    ...(effectiveProject !== undefined ? { projectId: effectiveProject } : {}),
                    ...(effectiveBoard !== undefined ? { board: effectiveBoard } : {}),
                    ...(effectiveIdemp ? { idempotencyKey: effectiveIdemp } : {}),
                    tasks: maybePlan.tasks,
                  }),
                },
              );

              if (opts.claim && batchResult.tasks.length === 1) {
                await performClaim(resolved, batchResult.tasks[0]!.identifier, {});
              }

              if (resolved.json) {
                console.log(JSON.stringify(batchResult, null, 2));
                return;
              }
              if (isScriptOutput(resolved)) {
                for (const t of batchResult.tasks) {
                  console.log(t.identifier);
                }
                return;
              }
              console.log(
                pc.green(`Created ${batchResult.tasks.length} task(s)${batchResult.idempotentReplay ? " (idempotent replay)" : ""}:`),
              );
              for (const t of batchResult.tasks) {
                console.log(`  ${pc.cyan(t.identifier)}  ${t.issue.title}${t.key ? pc.dim(` [${t.key}]`) : ""}`);
              }
              return;
            }
          }

          // Promote an existing backlog post?
          if (channelOrId && isIssueRef(channelOrId)) {
            const promoted = await resolved.client.tasks.create(channelOrId, {
              ...(priority ? { priority } : {}),
              ...(Object.keys(kvLabels).length > 0 ? { labels: kvLabels } : {}),
              ...(opts.project !== undefined ? { projectId: opts.project } : {}),
              ...(opts.board ? { board: true } : {}),
              ...(opts.for ? { for: opts.for } : {}),
              ...(opts.resultSchema ? { resultSchema: opts.resultSchema } : {}),
            });
            if (opts.claim) {
              await performClaim(resolved, promoted.identifier, {});
            }
            if (resolved.json) {
              console.log(JSON.stringify(promoted, null, 2));
              return;
            }
            if (isScriptOutput(resolved)) {
              console.log(promoted.identifier);
              return;
            }
            console.log(`${pc.cyan(promoted.identifier)}  queued  ${promoted.title}`);
            return;
          }

          // Single task create
          let channel: string | undefined;
          let inlineParts = [...textParts];
          let boardMode = Boolean(opts.board);

          if (!channelOrId) {
            if (opts.project || opts.board) {
              boardMode = true;
            } else {
              channel = "general";
            }
          } else if (isValidChannelRef(channelOrId) && (inlineParts.length > 0 || fileContent !== undefined || opts.title)) {
            channel = channelOrId.replace(/^#/, "");
          } else if ((opts.project || opts.board) && !isValidChannelRef(channelOrId)) {
            inlineParts = [channelOrId, ...inlineParts];
            boardMode = true;
          } else if (isValidChannelRef(channelOrId)) {
            channel = channelOrId.replace(/^#/, "");
          } else {
            inlineParts = [channelOrId, ...inlineParts];
            channel = opts.project || opts.board ? undefined : "general";
            if (!channel) boardMode = true;
          }

          const bodyText = fileContent ?? (inlineParts.length > 0 ? inlineParts.join(" ") : undefined);
          if (!bodyText?.trim() && !opts.title?.trim()) {
            throw new Error("Task requires text, --title, or --file.");
          }

          let created: HeadlessIssueView;
          if (needs.length > 0 || !channel) {
            const companyId = await resolved.resolveCompanyId();
            const taskPayload: PlanTaskInput = {
              ...(opts.title ? { title: opts.title } : {}),
              ...(bodyText ? { text: bodyText } : {}),
              ...(priority ? { priority } : {}),
              ...(Object.keys(kvLabels).length > 0 ? { labels: kvLabels } : {}),
              ...(tagLabels.length > 0 ? { tagLabels } : {}),
              ...(needs.length > 0 ? { needs } : {}),
              ...(opts.for ? { for: opts.for } : {}),
              ...(opts.resultSchema ? { resultSchema: opts.resultSchema } : {}),
              ...(boardMode ? { board: true } : {}),
            };
            const batch = await resolved.requestJson<BatchCreateIssuesResult>(
              `/api/companies/${encodeURIComponent(companyId)}/issues/batch`,
              {
                method: "POST",
                body: JSON.stringify({
                  ...(channel ? { channel } : {}),
                  ...(opts.project ? { projectId: opts.project } : {}),
                  ...(boardMode ? { board: true } : {}),
                  ...(opts.idempotencyKey ? { idempotencyKey: opts.idempotencyKey } : {}),
                  tasks: [taskPayload],
                }),
              },
            );
            created = batch.tasks[0]!.issue;
          } else {
            created = await resolved.client.tasks.create(channel, {
              ...(opts.title ? { title: opts.title } : {}),
              ...(bodyText ? { text: bodyText } : {}),
              ...(opts.project ? { projectId: opts.project } : {}),
              ...(boardMode ? { board: true } : {}),
              ...(priority ? { priority } : {}),
              ...(Object.keys(kvLabels).length > 0 ? { labels: kvLabels } : {}),
              ...(tagLabels.length > 0 ? { tagLabels } : {}),
              ...(opts.for ? { for: opts.for } : {}),
              ...(opts.resultSchema ? { resultSchema: opts.resultSchema } : {}),
              ...(opts.idempotencyKey ? { idempotencyKey: opts.idempotencyKey } : {}),
            });
          }

          if (opts.claim) {
            await performClaim(resolved, created.identifier, {});
          }

          if (resolved.json) {
            console.log(JSON.stringify(created, null, 2));
            return;
          }
          if (isScriptOutput(resolved)) {
            console.log(created.identifier);
            return;
          }
          console.log(
            `${pc.cyan(created.identifier)}  #${created.channel ?? "board"}  ${created.title}  ${pc.dim(`(${created.cursor})`)}`,
          );
        } catch (err) {
          handleBoardError(err, opts);
        }
      }),
  );

  addBoardClientOptions(
    tasksCmd
      .command("claim")
      .description("Claim a specific task or pop the oldest ready task from a queue")
      .argument("[id]", "Specific issue identifier/UUID to claim")
      .option("--ready [channel]", "Pop oldest ready task (optionally scoped to channel or prefix/)")
      .option("--channel <channel>", "Channel or prefix/ queue to claim from (implies --ready)")
      .option("--label <expr>", "Filter by label expression (repeatable)", collectOption, [])
      .option("--project <id-or-slug>", "Filter by project ID or slug")
      .option("--status <status>", "Claimable status filter (todo, backlog, in_review; repeatable)", collectOption, [])
      .option("--assignee <mode>", "Assignee filter (unassigned, me, any; default: unassigned)")
      .option("--mine", "Shorthand for --assignee me (claim tasks assigned to you)")
      .option("--lease <dur>", "Lease duration (e.g. 5m, 60s)")
      .option("--wait <dur>", "Wait up to duration if queue is empty (e.g. 10m, 5s)")
      .option("--include-untrusted", "Include tasks marked untrusted on wildcard --ready claims")
      .action(async (id: string | undefined, opts: TasksClaimOptions) => {
        let shouldExit1 = false;
        try {
          const resolved = resolveBoardClient(opts);
          const claimed = await performClaim(resolved, id, opts);
          if (!claimed) {
            if (resolved.json) {
              console.error(
                JSON.stringify({
                  error: opts.wait ? "timeout" : "no_ready_task",
                  reason: opts.wait ? "timeout" : "empty",
                  message: opts.wait ? "Timed out waiting for a ready task" : "No ready task available",
                }),
              );
            } else {
              console.error(pc.yellow(opts.wait ? "Timed out waiting for a ready task." : "No ready task available."));
            }
            shouldExit1 = true;
          } else if (resolved.json) {
            console.log(
              JSON.stringify(
                {
                  issue: claimed.task,
                  claimToken: claimed.claimToken,
                  claimEpoch: claimed.claimEpoch,
                  leaseExpiresAt: claimed.leaseExpiresAt,
                  cursor: claimed.cursor,
                },
                null,
                2,
              ),
            );
          } else if (isScriptOutput(resolved)) {
            console.log(claimed.task.identifier);
          } else {
            console.log(
              `${pc.green("Claimed")} ${pc.cyan(claimed.task.identifier)} (epoch=${claimed.claimEpoch}, expires=${claimed.leaseExpiresAt})`,
            );
          }
        } catch (err) {
          handleBoardError(err, opts);
        }
        if (shouldExit1) {
          process.exit(1);
        }
      }),
  );

  const runSubcmd = addBoardClientOptions(
    tasksCmd
      .command("run")
      .description("Claim a task, run a command with injected env & auto-renewed lease, and settle on exit")
      .argument("[args...]", "Optional task ID followed by -- <command...>")
      .option("--ready [channel]", "Pop oldest ready task (optionally scoped to channel or prefix/)")
      .option("--channel <channel>", "Channel or prefix/ queue to claim from (implies --ready)")
      .option("--label <expr>", "Filter by label expression (repeatable)", collectOption, [])
      .option("--project <id-or-slug>", "Filter by project ID or slug")
      .option("--status <status>", "Claimable status filter (todo, backlog, in_review; repeatable)", collectOption, [])
      .option("--assignee <mode>", "Assignee filter (unassigned, me, any; default: unassigned)")
      .option("--mine", "Shorthand for --assignee me (claim tasks assigned to you)")
      .option("--lease <dur>", "Lease duration (e.g. 5m, 60s)")
      .option("--wait <dur>", "Wait up to duration if queue is empty (e.g. 10m, 5s)")
      .option("--result <text>", "Completion message when command exits 0 without settling itself")
      .option("--requeue-on-error", "Requeue task back to todo when command exits non-zero")
      .option("--include-untrusted", "Include tasks marked untrusted on wildcard --ready claims"),
  );
  runSubcmd.action(async (args: string[], opts: TasksRunOptions, cmdObj: Command) => {
    let exitCode = 0;
    try {
      const resolved = resolveBoardClient(opts);
      const rawArgs = getRootRawArgs(cmdObj);
      const { id, cmd } = extractRunArgs(args, rawArgs, opts.ready !== undefined || Boolean(opts.channel));
      exitCode = await executeTasksRun(resolved, id, cmd, opts);
    } catch (err) {
      handleBoardError(err, opts);
    }
    if (exitCode !== 0) {
      process.exit(exitCode);
    }
  });

  addBoardClientOptions(
    tasksCmd
      .command("renew")
      .description("Extend the active lease on a claimed task")
      .argument("<id>", "Issue identifier or UUID")
      .option("--lease <dur>", "New lease duration (e.g. 5m)")
      .action(async (id: string, opts: TasksRenewOptions) => {
        try {
          const resolved = resolveBoardClient(opts);
          const companyId = await resolved.resolveCompanyId();
          const claim = resolveClaimCredentials({
            companyId,
            issueRef: id,
            activeProfile: resolved.profile,
            requireClaim: true,
          })!;
          const leaseSec = opts.lease
            ? Math.max(1, Math.round(parseDurationMs(opts.lease) / 1000))
            : undefined;
          const renewed = await resolved.requestJson<TaskClaimView>(
            `/api/issues/${encodeURIComponent(id)}/claim/renew`,
            {
              method: "POST",
              headers: { "x-paperclip-claim-token": claim.claimToken },
              body: JSON.stringify({
                claimToken: claim.claimToken,
                ...(claim.claimEpoch !== undefined ? { claimEpoch: claim.claimEpoch } : {}),
                ...(leaseSec !== undefined ? { leaseSec } : {}),
              }),
            },
          );
          saveClaimRecord({
            companyId: renewed.issue.companyId,
            issueId: renewed.issue.id,
            identifier: renewed.issue.identifier,
            claimToken: renewed.claimToken,
            claimEpoch: renewed.claimEpoch,
            leaseExpiresAt: renewed.leaseExpiresAt,
            profile: resolved.profile,
            updatedAt: new Date().toISOString(),
          });
          if (resolved.json) {
            console.log(JSON.stringify(renewed, null, 2));
            return;
          }
          console.log(
            `${pc.green("Renewed")} ${pc.cyan(renewed.issue.identifier)} (epoch=${renewed.claimEpoch}, expires=${renewed.leaseExpiresAt})`,
          );
        } catch (err) {
          handleBoardError(err, opts);
        }
      }),
  );

  addBoardClientOptions(
    tasksCmd
      .command("release")
      .description("Release a claimed task back to the ready queue (todo)")
      .argument("<id>", "Issue identifier or UUID")
      .argument("[comment...]", "Optional release note")
      .option("--comment <text>", "Optional release note")
      .option("-m, --message <text>", "Alias for --comment")
      .option("--channel <path>", "Atomically move task to another channel on release")
      .option("--label <k=v>", "Atomically set key=value label(s) on release (repeatable)", collectOption, [])
      .option("--unset <key>", "Atomically unset label key(s) on release (repeatable)", collectOption, [])
      .option("--status <status>", "Target status on release (todo, backlog, in_review; default: todo)")
      .action(async (id: string, commentParts: string[], opts: TasksReleaseOptions) => {
        try {
          const resolved = resolveBoardClient(opts);
          const companyId = await resolved.resolveCompanyId();
          const claim = resolveClaimCredentials({
            companyId,
            issueRef: id,
            activeProfile: resolved.profile,
            requireClaim: true,
          })!;
          const positional = commentParts.length > 0 ? commentParts.join(" ") : undefined;
          const comment = opts.comment ?? opts.message ?? positional;
          const { kvLabels } = parseLabelsList(opts.label);
          let targetStatus: ClaimableTaskStatus | undefined;
          if (opts.status) {
            const s = opts.status.trim().toLowerCase();
            if (!CLAIMABLE_TASK_STATUSES.includes(s as ClaimableTaskStatus)) {
              throw new Error(
                `Invalid --status "${opts.status}": expected one of ${CLAIMABLE_TASK_STATUSES.join(", ")}`,
              );
            }
            targetStatus = s as ClaimableTaskStatus;
          }
          const result = await resolved.requestJson<{ released: boolean; cursor: string }>(
            `/api/issues/${encodeURIComponent(id)}/claim/release`,
            {
              method: "POST",
              headers: { "x-paperclip-claim-token": claim.claimToken },
              body: JSON.stringify({
                claimToken: claim.claimToken,
                ...(claim.claimEpoch !== undefined ? { claimEpoch: claim.claimEpoch } : {}),
                ...(comment !== undefined ? { comment } : {}),
                ...(opts.channel ? { channel: opts.channel } : {}),
                ...(Object.keys(kvLabels).length > 0 ? { labels: kvLabels } : {}),
                ...(opts.unset && opts.unset.length > 0 ? { unsetLabels: opts.unset } : {}),
                ...(targetStatus ? { status: targetStatus } : {}),
              }),
            },
          );
          deleteClaimRecord(companyId, id);
          if (resolved.json) {
            console.log(JSON.stringify(result, null, 2));
            return;
          }
          console.log(
            `${pc.yellow("Released")} ${pc.cyan(id)} back to ${targetStatus ?? "todo"} (${result.cursor})`,
          );
        } catch (err) {
          handleBoardError(err, opts);
        }
      }),
  );

  addBoardClientOptions(
    tasksCmd
      .command("complete")
      .description("Complete a claimed task (status=done), validating any required resultSchema")
      .argument("<id>", "Issue identifier or UUID")
      .argument("[result...]", "Completion summary message")
      .option("-m, --message <text>", "Completion summary message")
      .option("--comment <text>", "Alias for --message")
      .option("--data <json>", "Structured JSON result payload")
      .option("--pr <url>", "Pull request URL to attach")
      .option("--attach <file>", "Attach file(s) to the task", collectOption, [])
      .option("--result-schema <ref>", "Schema ref (<name>@<version>) for --data")
      .action(async (id: string, resultParts: string[], opts: TasksCompleteOptions) => {
        try {
          const resolved = resolveBoardClient(opts);
          const companyId = await resolved.resolveCompanyId();
          const claim = resolveClaimCredentials({
            companyId,
            issueRef: id,
            activeProfile: resolved.profile,
            requireClaim: true,
          })!;
          const positional = resultParts.length > 0 ? resultParts.join(" ") : undefined;
          const message = opts.message ?? opts.comment ?? positional;
          let dataObj: Record<string, unknown> | undefined;
          if (opts.data !== undefined) {
            const parsed = parseJsonArg(opts.data, "--data");
            if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
              throw new Error("--data must be a JSON object");
            }
            dataObj = parsed as Record<string, unknown>;
          }

          if (opts.attach && opts.attach.length > 0) {
            const targetIssueId = claim.issueId ?? id;
            await resolved.uploadIssueAttachments(companyId, targetIssueId, opts.attach);
          }

          const updated = await resolved.requestJson<HeadlessIssueView>(
            `/api/issues/${encodeURIComponent(id)}/claim/complete`,
            {
              method: "POST",
              headers: { "x-paperclip-claim-token": claim.claimToken },
              body: JSON.stringify({
                claimToken: claim.claimToken,
                ...(claim.claimEpoch !== undefined ? { claimEpoch: claim.claimEpoch } : {}),
                ...(message !== undefined ? { message } : {}),
                ...(dataObj !== undefined ? { data: dataObj } : {}),
                ...(opts.pr !== undefined ? { prUrl: opts.pr } : {}),
                ...(opts.resultSchema !== undefined ? { resultSchema: opts.resultSchema } : {}),
              }),
            },
          );
          deleteClaimRecord(companyId, id);

          if (resolved.json) {
            console.log(JSON.stringify(updated, null, 2));
            return;
          }
          if (isScriptOutput(resolved)) {
            console.log(updated.identifier);
            return;
          }
          console.log(`${pc.green("Completed")} ${pc.cyan(updated.identifier)} (${updated.cursor})`);
        } catch (err) {
          handleBoardError(err, opts);
        }
      }),
  );

  addBoardClientOptions(
    tasksCmd
      .command("fail")
      .description("Fail a claimed task (blocks by default, or returns to todo with --requeue)")
      .argument("<id>", "Issue identifier or UUID")
      .argument("[reason...]", "Failure reason")
      .option("--reason <text>", "Failure reason")
      .option("-m, --message <text>", "Alias for --reason")
      .option("--requeue", "Return task to todo for another worker attempt")
      .action(async (id: string, reasonParts: string[], opts: TasksFailOptions) => {
        try {
          const resolved = resolveBoardClient(opts);
          const companyId = await resolved.resolveCompanyId();
          const claim = resolveClaimCredentials({
            companyId,
            issueRef: id,
            activeProfile: resolved.profile,
            requireClaim: true,
          })!;
          const positional = reasonParts.length > 0 ? reasonParts.join(" ") : undefined;
          const reason = (opts.reason ?? opts.message ?? positional)?.trim();
          if (!reason) {
            throw new Error("Specify a failure reason via positional <reason> or --reason <text>.");
          }
          const updated = await resolved.requestJson<HeadlessIssueView>(
            `/api/issues/${encodeURIComponent(id)}/claim/fail`,
            {
              method: "POST",
              headers: { "x-paperclip-claim-token": claim.claimToken },
              body: JSON.stringify({
                claimToken: claim.claimToken,
                ...(claim.claimEpoch !== undefined ? { claimEpoch: claim.claimEpoch } : {}),
                reason,
                requeue: Boolean(opts.requeue),
              }),
            },
          );
          deleteClaimRecord(companyId, id);

          if (resolved.json) {
            console.log(JSON.stringify(updated, null, 2));
            return;
          }
          console.log(
            `${pc.yellow(opts.requeue ? "Requeued" : "Blocked")} ${pc.cyan(updated.identifier)} (status=${updated.status})`,
          );
        } catch (err) {
          handleBoardError(err, opts);
        }
      }),
  );

  addBoardClientOptions(
    tasksCmd
      .command("block")
      .description("Mark a task as blocked with a reason, or park it waiting on --needs dependencies")
      .argument("<id>", "Issue identifier or UUID")
      .argument("[reason...]", "Blocking reason")
      .option("--reason <text>", "Blocking reason")
      .option("-m, --message <text>", "Alias for --reason")
      .option("--needs <id>", "Add blocker dependency ID/identifier and release lease to wait in todo (repeatable)", collectOption, [])
      .action(async (id: string, reasonParts: string[], opts: TasksBlockOptions) => {
        try {
          const resolved = resolveBoardClient(opts);
          const positional = reasonParts.length > 0 ? reasonParts.join(" ") : undefined;
          const reason = (opts.reason ?? opts.message ?? positional)?.trim();
          const needs = splitCsvValues(opts.needs);
          if (!reason && needs.length === 0) {
            throw new Error("Specify a blocking reason or at least one --needs <id> dependency.");
          }
          const companyId = await resolved.resolveCompanyId();
          const claim = resolveClaimCredentials({
            companyId,
            issueRef: id,
            activeProfile: resolved.profile,
            requireClaim: false,
          });

          if (needs.length > 0) {
            const deps = await resolved.client.tasks.updateDependencies(id, {
              add: needs,
              releaseLease: true,
              ...(claim ? { claimToken: claim.claimToken } : {}),
              ...(claim?.claimEpoch !== undefined ? { claimEpoch: claim.claimEpoch } : {}),
              ...(reason ? { comment: reason } : {}),
            });
            if (claim) {
              deleteClaimRecord(companyId, id);
            }
            if (resolved.json) {
              console.log(JSON.stringify(deps, null, 2));
              return;
            }
            console.log(
              `${pc.yellow("Waiting")} ${pc.cyan(deps.identifier)} on ${needs.join(", ")} (${deps.cursor})`,
            );
            return;
          }

          let updated: HeadlessIssueView;
          if (claim) {
            updated = await resolved.requestJson<HeadlessIssueView>(
              `/api/issues/${encodeURIComponent(id)}/claim/fail`,
              {
                method: "POST",
                headers: { "x-paperclip-claim-token": claim.claimToken },
                body: JSON.stringify({
                  claimToken: claim.claimToken,
                  ...(claim.claimEpoch !== undefined ? { claimEpoch: claim.claimEpoch } : {}),
                  reason: reason!,
                  requeue: false,
                }),
              },
            );
            deleteClaimRecord(companyId, id);
          } else {
            updated = await resolved.requestJson<HeadlessIssueView>(
              `/api/issues/${encodeURIComponent(id)}`,
              {
                method: "PATCH",
                body: JSON.stringify({ status: "blocked" }),
              },
            );
            await resolved.client.reply(id, reason!);
          }

          if (resolved.json) {
            console.log(JSON.stringify(updated, null, 2));
            return;
          }
          console.log(`${pc.yellow("Blocked")} ${pc.cyan(updated.identifier)} (${updated.cursor})`);
        } catch (err) {
          handleBoardError(err, opts);
        }
      }),
  );

  addBoardClientOptions(
    tasksCmd
      .command("unblock")
      .description("Unblock a task back to todo (ready)")
      .argument("<id>", "Issue identifier or UUID")
      .action(async (id: string, opts: BoardCommonOptions) => {
        try {
          const resolved = resolveBoardClient(opts);
          const updated = await resolved.requestJson<HeadlessIssueView>(
            `/api/issues/${encodeURIComponent(id)}`,
            {
              method: "PATCH",
              body: JSON.stringify({ status: "todo" }),
            },
          );
          if (resolved.json) {
            console.log(JSON.stringify(updated, null, 2));
            return;
          }
          console.log(`${pc.green("Unblocked")} ${pc.cyan(updated.identifier)} (status=${updated.status})`);
        } catch (err) {
          handleBoardError(err, opts);
        }
      }),
  );

  registerTaskWorkflowCommands(tasksCmd);
}
