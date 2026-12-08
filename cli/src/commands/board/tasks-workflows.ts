import type { Command } from "commander";
import pc from "picocolors";
import { ISSUE_PRIORITIES, type IssuePriority } from "@paperclipai/shared";
import {
  CLAIMABLE_TASK_STATUSES,
  type ClaimableTaskStatus,
  type HeadlessIssueView,
  type TaskDependenciesView,
} from "@paperclipai/shared/sdk";
import {
  addBoardClientOptions,
  collectOption,
  handleBoardError,
  isScriptOutput,
  parseLabelsList,
  resolveBoardClient,
  splitCsvValues,
  type BoardCommonOptions,
} from "./client.js";
import { deleteClaimRecord, resolveClaimCredentials } from "./store.js";

interface TasksAssignOptions extends BoardCommonOptions {
  unassign?: boolean;
  keepStatus?: boolean;
  force?: boolean;
  comment?: string;
  message?: string;
}

interface TasksHandoffOptions extends BoardCommonOptions {
  channel?: string;
  label?: string[];
  unset?: string[];
  if?: string[];
  status?: string;
  assignee?: string;
  unassign?: boolean;
  priority?: string;
  resultSchema?: string;
  clearResultSchema?: boolean;
  comment?: string;
  message?: string;
}

interface TasksCancelOptions extends BoardCommonOptions {
  reason?: string;
  message?: string;
  force?: boolean;
}

interface TasksReopenOptions extends BoardCommonOptions {
  status?: string;
  comment?: string;
  message?: string;
}

interface TasksDepsMutateOptions extends BoardCommonOptions {
  needs?: string[];
  release?: boolean;
  comment?: string;
  message?: string;
}

function parseOptionalClaimableStatus(raw?: string): ClaimableTaskStatus | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim().toLowerCase();
  if (!CLAIMABLE_TASK_STATUSES.includes(trimmed as ClaimableTaskStatus)) {
    throw new Error(
      `Invalid status "${raw}": expected one of ${CLAIMABLE_TASK_STATUSES.join(", ")}`,
    );
  }
  return trimmed as ClaimableTaskStatus;
}

function parseIfPairs(rawPairs: string[] | undefined): Record<string, string | null> | undefined {
  if (!rawPairs || rawPairs.length === 0) return undefined;
  const out: Record<string, string | null> = {};
  for (const expr of rawPairs) {
    const idx = expr.indexOf("=");
    if (idx <= 0) {
      throw new Error(`Invalid --if expression "${expr}": expected key=value or key=null`);
    }
    const key = expr.slice(0, idx).trim();
    const val = expr.slice(idx + 1).trim();
    out[key] = val === "" || val === "null" ? null : val;
  }
  return out;
}

function formatDependencies(deps: TaskDependenciesView): void {
  console.log(`${pc.cyan(deps.identifier)} (status=${deps.status})`);
  if (deps.blockedBy.length === 0) {
    console.log(`  blocked by: ${pc.dim("(none)")}`);
  } else {
    console.log("  blocked by:");
    for (const item of deps.blockedBy) {
      console.log(`    - ${pc.cyan(item.identifier)} [${item.status}] ${item.title}`);
    }
  }
  if (deps.blocks.length === 0) {
    console.log(`  blocks:     ${pc.dim("(none)")}`);
  } else {
    console.log("  blocks:");
    for (const item of deps.blocks) {
      console.log(`    - ${pc.cyan(item.identifier)} [${item.status}] ${item.title}`);
    }
  }
}

export function registerTaskWorkflowCommands(tasksCmd: Command): void {
  addBoardClientOptions(
    tasksCmd
      .command("assign")
      .description("Assign an existing task or channel post to a registered agent (or --unassign)")
      .argument("<id>", "Issue identifier or UUID")
      .argument("[agent]", "Target agent (@name, slug, or UUID)")
      .option("--unassign", "Clear assignee and return task to the unassigned pool")
      .option("--keep-status", "Do not auto-promote a passive backlog post to todo")
      .option("--force", "Fence and clear an active worker lease if currently claimed")
      .option("--comment <text>", "Optional handoff note")
      .option("-m, --message <text>", "Alias for --comment")
      .action(async (id: string, agent: string | undefined, opts: TasksAssignOptions) => {
        try {
          const resolved = resolveBoardClient(opts);
          if (!opts.unassign && !agent) {
            throw new Error("Specify an <agent> or pass --unassign.");
          }
          const comment = opts.comment ?? opts.message;
          const updated: HeadlessIssueView = await resolved.client.tasks.assign(
            id,
            opts.unassign ? null : agent!,
            {
              ...(opts.unassign ? { unassign: true } : {}),
              ...(opts.keepStatus ? { keepStatus: true } : {}),
              ...(opts.force ? { force: true } : {}),
              ...(comment !== undefined ? { comment } : {}),
            },
          );
          const companyId = await resolved.resolveCompanyId();
          if (opts.force) {
            deleteClaimRecord(companyId, id);
          }
          if (resolved.json) {
            console.log(JSON.stringify(updated, null, 2));
            return;
          }
          if (isScriptOutput(resolved)) {
            console.log(updated.identifier);
            return;
          }
          const targetDesc = opts.unassign
            ? "unassigned pool"
            : pc.bold(agent!);
          console.log(
            `${pc.green("Assigned")} ${pc.cyan(updated.identifier)} -> ${targetDesc} (status=${updated.status}, ${updated.cursor})`,
          );
        } catch (err) {
          handleBoardError(err, opts);
        }
      }),
  );

  addBoardClientOptions(
    tasksCmd
      .command("handoff")
      .alias("move")
      .description("Atomically move channel, update labels/assignee/status, and release any active lease")
      .argument("<id>", "Issue identifier or UUID")
      .argument("[channel]", "Optional target channel path")
      .option("--channel <path>", "Target channel path")
      .option("--label <k=v>", "Set key=value label(s) (repeatable)", collectOption, [])
      .option("--unset <key>", "Unset label key(s) (repeatable)", collectOption, [])
      .option("--if <k=v>", "CAS precondition (key=value or key=null, repeatable)", collectOption, [])
      .option("--status <status>", "Target status (todo, backlog, in_review; default: todo)")
      .option("--assignee <agent>", "Push-assign to a registered agent (@name, slug, or UUID)")
      .option("--unassign", "Clear assignee so the target queue pool can claim it")
      .option("--priority <level>", "Update priority (critical, high, medium, low)")
      .option("--result-schema <ref>", "Require structured result schema (<name>@<version>)")
      .option("--clear-result-schema", "Clear required result schema")
      .option("--comment <text>", "Handoff note")
      .option("-m, --message <text>", "Alias for --comment")
      .action(async (id: string, channelArg: string | undefined, opts: TasksHandoffOptions) => {
        try {
          const resolved = resolveBoardClient(opts);
          const companyId = await resolved.resolveCompanyId();
          const claim = resolveClaimCredentials({
            companyId,
            issueRef: id,
            activeProfile: resolved.profile,
            requireClaim: false,
          });

          const { kvLabels: labels } = parseLabelsList(opts.label);
          const ifLabels = parseIfPairs(opts.if);
          const status = parseOptionalClaimableStatus(opts.status);

          let priority: IssuePriority | undefined;
          if (opts.priority) {
            if (!ISSUE_PRIORITIES.includes(opts.priority as IssuePriority)) {
              throw new Error(
                `Invalid priority "${opts.priority}": expected one of ${ISSUE_PRIORITIES.join(", ")}`,
              );
            }
            priority = opts.priority as IssuePriority;
          }

          const targetChannel = opts.channel ?? channelArg;
          const comment = opts.comment ?? opts.message;

          const updated = await resolved.client.tasks.handoff(id, {
            ...(claim ? { claimToken: claim.claimToken } : {}),
            ...(claim?.claimEpoch !== undefined ? { claimEpoch: claim.claimEpoch } : {}),
            ...(targetChannel ? { channel: targetChannel } : {}),
            ...(status ? { status } : {}),
            ...(Object.keys(labels).length > 0 ? { labels } : {}),
            ...(opts.unset && opts.unset.length > 0 ? { unsetLabels: opts.unset } : {}),
            ...(ifLabels ? { ifLabels } : {}),
            ...(opts.unassign
              ? { unassign: true }
              : opts.assignee !== undefined
                ? { assignee: opts.assignee }
                : {}),
            ...(priority ? { priority } : {}),
            ...(opts.clearResultSchema
              ? { resultSchema: null }
              : opts.resultSchema !== undefined
                ? { resultSchema: opts.resultSchema }
                : {}),
            ...(comment !== undefined ? { comment } : {}),
          });

          if (claim) {
            deleteClaimRecord(companyId, id);
          }

          if (resolved.json) {
            console.log(JSON.stringify(updated, null, 2));
            return;
          }
          if (isScriptOutput(resolved)) {
            console.log(updated.identifier);
            return;
          }
          const chLabel = updated.channel ? `#${updated.channel}` : "board";
          console.log(
            `${pc.green("Handed off")} ${pc.cyan(updated.identifier)} -> ${chLabel} (status=${updated.status}, ${updated.cursor})`,
          );
        } catch (err) {
          handleBoardError(err, opts);
        }
      }),
  );

  addBoardClientOptions(
    tasksCmd
      .command("cancel")
      .description("Cancel a task (status=cancelled), releasing any active lease")
      .argument("<id>", "Issue identifier or UUID")
      .argument("[reason...]", "Optional cancellation reason")
      .option("--reason <text>", "Cancellation reason")
      .option("-m, --message <text>", "Alias for --reason")
      .option("--force", "Force-cancel even if another worker currently holds a lease")
      .action(async (id: string, reasonParts: string[], opts: TasksCancelOptions) => {
        try {
          const resolved = resolveBoardClient(opts);
          const companyId = await resolved.resolveCompanyId();
          const claim = resolveClaimCredentials({
            companyId,
            issueRef: id,
            activeProfile: resolved.profile,
            requireClaim: false,
          });
          const positional = reasonParts.length > 0 ? reasonParts.join(" ") : undefined;
          const reason = opts.reason ?? opts.message ?? positional;

          const updated = await resolved.client.tasks.cancel(id, {
            ...(claim ? { claimToken: claim.claimToken } : {}),
            ...(claim?.claimEpoch !== undefined ? { claimEpoch: claim.claimEpoch } : {}),
            ...(reason !== undefined ? { reason } : {}),
            ...(opts.force ? { force: true } : {}),
          });
          if (claim || opts.force) {
            deleteClaimRecord(companyId, id);
          }

          if (resolved.json) {
            console.log(JSON.stringify(updated, null, 2));
            return;
          }
          if (isScriptOutput(resolved)) {
            console.log(updated.identifier);
            return;
          }
          console.log(
            `${pc.yellow("Cancelled")} ${pc.cyan(updated.identifier)} (${updated.cursor})`,
          );
        } catch (err) {
          handleBoardError(err, opts);
        }
      }),
  );

  addBoardClientOptions(
    tasksCmd
      .command("reopen")
      .description("Reopen a completed, cancelled, or blocked task back to todo (or backlog)")
      .argument("<id>", "Issue identifier or UUID")
      .argument("[comment...]", "Optional reopen note")
      .option("--status <status>", "Target status (todo or backlog; default: todo)")
      .option("--comment <text>", "Reopen note")
      .option("-m, --message <text>", "Alias for --comment")
      .action(async (id: string, commentParts: string[], opts: TasksReopenOptions) => {
        try {
          const resolved = resolveBoardClient(opts);
          const positional = commentParts.length > 0 ? commentParts.join(" ") : undefined;
          const comment = opts.comment ?? opts.message ?? positional;
          let status: "todo" | "backlog" | undefined;
          if (opts.status) {
            const s = opts.status.trim().toLowerCase();
            if (s !== "todo" && s !== "backlog") {
              throw new Error(`Invalid reopen status "${opts.status}": expected todo or backlog`);
            }
            status = s;
          }
          const updated = await resolved.client.tasks.reopen(id, {
            ...(status ? { status } : {}),
            ...(comment !== undefined ? { comment } : {}),
          });

          if (resolved.json) {
            console.log(JSON.stringify(updated, null, 2));
            return;
          }
          if (isScriptOutput(resolved)) {
            console.log(updated.identifier);
            return;
          }
          console.log(
            `${pc.green("Reopened")} ${pc.cyan(updated.identifier)} (status=${updated.status}, ${updated.cursor})`,
          );
        } catch (err) {
          handleBoardError(err, opts);
        }
      }),
  );

  const depsCmd = tasksCmd
    .command("deps")
    .description("Inspect or modify task dependencies (blocked_by / blocks)");

  addBoardClientOptions(
    depsCmd
      .command("list")
      .description("List blockers and dependents for a task")
      .argument("<id>", "Issue identifier or UUID")
      .action(async (id: string, opts: BoardCommonOptions) => {
        try {
          const resolved = resolveBoardClient(opts);
          const deps = await resolved.client.tasks.dependencies(id);
          if (resolved.json) {
            console.log(JSON.stringify(deps, null, 2));
            return;
          }
          formatDependencies(deps);
        } catch (err) {
          handleBoardError(err, opts);
        }
      }),
  );

  addBoardClientOptions(
    depsCmd
      .command("add")
      .description("Add one or more prerequisite blockers (--needs) to a task")
      .argument("<id>", "Issue identifier or UUID")
      .argument("[needs...]", "Blocker issue identifier(s) or UUID(s)")
      .option("--needs <id>", "Blocker issue ID/identifier (repeatable or comma-separated)", collectOption, [])
      .option("--release", "Release any active lease so the task waits in todo until blockers finish")
      .option("--comment <text>", "Optional note")
      .option("-m, --message <text>", "Alias for --comment")
      .action(async (id: string, needsArgs: string[], opts: TasksDepsMutateOptions) => {
        try {
          const resolved = resolveBoardClient(opts);
          const add = [...splitCsvValues(opts.needs), ...splitCsvValues(needsArgs)];
          if (add.length === 0) {
            throw new Error("Specify at least one blocker via positional <needs...> or --needs <id>.");
          }
          const companyId = await resolved.resolveCompanyId();
          const claim = opts.release
            ? resolveClaimCredentials({
                companyId,
                issueRef: id,
                activeProfile: resolved.profile,
                requireClaim: false,
              })
            : undefined;
          const comment = opts.comment ?? opts.message;

          const deps = await resolved.client.tasks.updateDependencies(id, {
            add,
            ...(opts.release ? { releaseLease: true } : {}),
            ...(claim ? { claimToken: claim.claimToken } : {}),
            ...(claim?.claimEpoch !== undefined ? { claimEpoch: claim.claimEpoch } : {}),
            ...(comment !== undefined ? { comment } : {}),
          });
          if (claim && opts.release) {
            deleteClaimRecord(companyId, id);
          }

          if (resolved.json) {
            console.log(JSON.stringify(deps, null, 2));
            return;
          }
          formatDependencies(deps);
        } catch (err) {
          handleBoardError(err, opts);
        }
      }),
  );

  addBoardClientOptions(
    depsCmd
      .command("remove")
      .description("Remove one or more prerequisite blockers from a task")
      .argument("<id>", "Issue identifier or UUID")
      .argument("[needs...]", "Blocker issue identifier(s) or UUID(s) to remove")
      .option("--needs <id>", "Blocker issue ID/identifier to remove (repeatable or comma-separated)", collectOption, [])
      .action(async (id: string, needsArgs: string[], opts: TasksDepsMutateOptions) => {
        try {
          const resolved = resolveBoardClient(opts);
          const remove = [...splitCsvValues(opts.needs), ...splitCsvValues(needsArgs)];
          if (remove.length === 0) {
            throw new Error("Specify at least one blocker to remove.");
          }
          const deps = await resolved.client.tasks.updateDependencies(id, { remove });
          if (resolved.json) {
            console.log(JSON.stringify(deps, null, 2));
            return;
          }
          formatDependencies(deps);
        } catch (err) {
          handleBoardError(err, opts);
        }
      }),
  );
}
