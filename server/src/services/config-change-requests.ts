import { createHash } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { agents, approvals, companies, toolConnections, type Db } from "@paperclipai/db";
import {
  CONFIG_CHANGE_RUNTIME_FIELD_LABELS,
  configChangeForbiddenReason,
  isBannedConfigChangeModel,
  isConfigChangeApprovalPayload,
  looksLikeSecretValue,
  proposeConfigChangeSchema,
  type ConfigChange,
  type ConfigChangeApprovalPayload,
  type ConfigChangeDiff,
  type ConfigChangeKind,
  type ConfigChangeOf,
  type ConfigChangeOutcome,
  type ConfigChangeRuntimeField,
} from "@paperclipai/shared";
import { readPaperclipSkillSyncPreference } from "@paperclipai/adapter-utils/server-utils";
import { conflict, forbidden, notFound, unprocessable } from "../errors.js";
import { resolvableApprovalStatuses } from "../lib/approval-records.js";
import { logger } from "../middleware/logger.js";
import { logActivity } from "./activity-log.js";
import { agentService } from "./agents.js";
import { agentFileStore } from "./agent-file-store.js";
import { instructionPath } from "./agent-instruction-files.js";
import { agentInstructionRevisionService } from "./agent-instruction-revisions.js";
import { agentInstructionsBundleMode, agentInstructionsService, deriveBundleState } from "./agent-instructions.js";
import { approvalRecords } from "./approvals.js";
import { writeApprovalChange } from "./approval-work-notifications.js";
import { readCompanyInstructions, updateCompanyInstructions } from "./company-instructions.js";
import { issueApprovalService } from "./issue-approvals.js";
import { issueService } from "./issues.js";

/**
 * Config change requests (see packages/shared/src/config-change-requests.ts).
 *
 * An agent proposes one exact change. The server snapshots what the target
 * looks like now, stores both on an approval of type `config_change`, and the
 * owner decides it from the Inbox. On approval the server re-reads the target:
 * if it still matches the snapshot it applies exactly the stored change with
 * the approver's authority (never the agent's), otherwise it marks the request
 * stale and the agent re-proposes. Nothing changes without approval.
 */

export type ConfigChangeActor = Express.Request["actor"];

export type ConfigChangeApplyResult = { message: string; details?: Record<string, unknown> };

/**
 * Kinds whose apply step lives with route-level helpers (skill sync runs the
 * adapter's own sync; tool connect runs the connection wizard's service). The
 * owning route registers the port when it is built.
 */
type PortKind = Extract<ConfigChangeKind, "agent_skills" | "tool_connect">;
export type ConfigChangePort<K extends PortKind> = (input: {
  companyId: string;
  change: ConfigChangeOf<K>;
  actor: ConfigChangeActor;
}) => Promise<ConfigChangeApplyResult>;

const ports: { [K in PortKind]?: ConfigChangePort<K> } = {};

export function registerConfigChangePort<K extends PortKind>(kind: K, port: ConfigChangePort<K>) {
  (ports as Record<string, unknown>)[kind] = port;
}

/** Test hook: forget registered ports. */
export function resetConfigChangePortsForTests() {
  for (const key of Object.keys(ports)) delete (ports as Record<string, unknown>)[key];
}

type AgentRow = typeof agents.$inferSelect;
type ApprovalRow = typeof approvals.$inferSelect;

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value ?? null);
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  const record = value as Record<string, unknown>;
  return `{${Object.keys(record).sort().filter((key) => record[key] !== undefined)
    .map((key) => `${JSON.stringify(key)}:${stableStringify(record[key])}`).join(",")}}`;
}

export function configChangeStateHash(value: unknown) {
  return createHash("sha256").update(stableStringify(value)).digest("hex");
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function plural(count: number, word: string) {
  return `${count} ${word}${count === 1 ? "" : "s"}`;
}

function listText(values: string[]) {
  return values.length ? values.map((value) => `- ${value}`).join("\n") : "(none)";
}

function displayValue(value: unknown) {
  return value === undefined || value === null || value === "" ? "(not set)" : String(value);
}

/** Every free-text value in a change, for the credential check. */
function changeTexts(change: ConfigChange): string[] {
  switch (change.kind) {
    case "agent_instructions_file": return [change.path, change.content];
    case "agent_skills": return change.skills;
    case "tool_connect": return [change.link, change.name ?? ""];
    case "company_instructions": return [change.instructions];
    case "agent_runtime_config": return Object.values(change.changes).map((value) => String(value ?? ""));
  }
}

function desiredSkills(agent: AgentRow) {
  const preference = readPaperclipSkillSyncPreference(asRecord(agent.adapterConfig));
  return Array.from(new Set(preference.desiredSkills)).sort();
}

function nextSkills(current: string[], change: ConfigChangeOf<"agent_skills">) {
  const requested = Array.from(new Set(change.skills));
  if (change.mode === "replace") return [...requested].sort();
  if (change.mode === "remove") return current.filter((key) => !requested.includes(key));
  return Array.from(new Set([...current, ...requested])).sort();
}

function normalizeLink(link: string) {
  return link.trim().replace(/\/+$/, "").toLowerCase();
}

export function configChangeRequestService(db: Db) {
  const records = approvalRecords(db);
  const instructions = agentInstructionsService(db);
  const agentFiles = agentFileStore(db);
  const instructionRevisions = agentInstructionRevisionService(db);
  const issueApprovals = issueApprovalService(db);
  const issues = issueService(db);
  const inFlight = new Set<string>();

  async function getAgent(companyId: string, agentId: string) {
    const [agent] = await db.select().from(agents).where(and(eq(agents.id, agentId), eq(agents.companyId, companyId)));
    if (!agent) throw notFound("Agent not found in this company");
    return agent;
  }

  /** An agent may propose changes to itself or anyone who reports to it, at any depth. */
  async function assertAgentScope(companyId: string, requesterAgentId: string, targetAgentId: string) {
    if (requesterAgentId === targetAgentId) return;
    const rows = await db.select({ id: agents.id, reportsTo: agents.reportsTo }).from(agents).where(eq(agents.companyId, companyId));
    const managerOf = new Map(rows.map((row) => [row.id, row.reportsTo]));
    const seen = new Set<string>();
    let cursor = managerOf.get(targetAgentId) ?? null;
    while (cursor && !seen.has(cursor)) {
      if (cursor === requesterAgentId) return;
      seen.add(cursor);
      cursor = managerOf.get(cursor) ?? null;
    }
    throw forbidden("You can propose changes only for yourself or agents who report to you", { code: "config_change_out_of_scope" });
  }

  async function readInstructionFile(agent: AgentRow, path: string) {
    try {
      const file = await instructions.readFile(agent, path);
      return { path, exists: true, content: file.content, contentHash: file.contentHash ?? null };
    } catch (error) {
      if ((error as { status?: number }).status === 404) return { path, exists: false, content: "", contentHash: null };
      throw error;
    }
  }

  async function matchingToolConnections(companyId: string, link: string) {
    const wanted = normalizeLink(link);
    const rows = await db.select({
      id: toolConnections.id, name: toolConnections.name, status: toolConnections.status,
      config: toolConnections.config, transportConfig: toolConnections.transportConfig,
    }).from(toolConnections).where(eq(toolConnections.companyId, companyId));
    return rows
      .filter((row) => JSON.stringify([row.config, row.transportConfig]).toLowerCase().includes(wanted))
      .map((row) => ({ id: row.id, name: row.name, status: row.status }))
      .sort((left, right) => left.id.localeCompare(right.id));
  }

  /** What the change's target looks like right now. Compared again at approval. */
  async function readBefore(companyId: string, change: ConfigChange): Promise<unknown> {
    switch (change.kind) {
      case "agent_instructions_file": {
        const agent = await getAgent(companyId, change.agentId);
        const file = await readInstructionFile(agent, instructionPath(change.path));
        return { path: file.path, exists: file.exists, content: file.content };
      }
      case "agent_skills":
        return { desiredSkills: desiredSkills(await getAgent(companyId, change.agentId)) };
      case "tool_connect":
        return { connections: await matchingToolConnections(companyId, change.link) };
      case "company_instructions":
        return { instructions: (await readCompanyInstructions(companyId)).instructions };
      case "agent_runtime_config": {
        const config = asRecord((await getAgent(companyId, change.agentId)).adapterConfig);
        const values: Record<string, unknown> = {};
        for (const key of Object.keys(change.changes)) values[key] = config[key] ?? null;
        return { values };
      }
    }
  }

  async function describe(companyId: string, change: ConfigChange, before: unknown, agentNames: Map<string, string>) {
    const record = asRecord(before);
    const agentName = "agentId" in change ? agentNames.get(change.agentId) ?? "the agent" : null;
    switch (change.kind) {
      case "agent_instructions_file": {
        const exists = record.exists === true;
        return {
          title: `${exists ? "Edit" : "Add"} ${change.path} for ${agentName}`,
          summary: `${exists ? "Replaces" : "Creates"} ${agentName}'s instructions file \`${change.path}\` with the text below.`,
          label: `${agentName}: ${change.path}`,
          diff: { label: change.path, before: String(record.content ?? ""), after: change.content },
        };
      }
      case "agent_skills": {
        const current = (record.desiredSkills as string[] | undefined) ?? [];
        const next = nextSkills(current, change);
        const added = next.filter((key) => !current.includes(key));
        const removed = current.filter((key) => !next.includes(key));
        const parts = [
          added.length ? `adds ${added.join(", ")}` : null,
          removed.length ? `removes ${removed.join(", ")}` : null,
        ].filter(Boolean);
        const title = change.mode === "add"
          ? `Add ${plural(added.length || change.skills.length, "skill")} to ${agentName}`
          : change.mode === "remove"
            ? `Remove ${plural(removed.length || change.skills.length, "skill")} from ${agentName}`
            : `Replace ${agentName}'s skills`;
        return {
          title,
          summary: `${agentName}'s skills: ${parts.join("; ") || "no change"}.`,
          label: `${agentName}: skills`,
          diff: { label: "Skills", before: listText(current), after: listText(next) },
        };
      }
      case "tool_connect": {
        const names = change.agentIds.map((id) => agentNames.get(id) ?? id);
        const connections = (record.connections as Array<{ name: string; status: string }> | undefined) ?? [];
        const toolName = change.name ?? new URL(change.link).hostname;
        return {
          title: `Connect ${toolName}`,
          summary: `Connects ${toolName} (${change.link})${names.length ? ` and turns it on for ${names.join(", ")}` : ""}. `
            + "If the tool needs a sign-in or key, you finish that step yourself; this request never enters credentials.",
          label: toolName,
          diff: {
            label: "Tool connections",
            before: connections.length ? connections.map((row) => `- ${row.name} (${row.status})`).join("\n") : "(not connected)",
            after: [`- ${toolName}: ${change.link}`, `- Agents: ${names.length ? names.join(", ") : "(none yet)"}`].join("\n"),
          },
        };
      }
      case "company_instructions":
        return {
          title: "Edit company instructions",
          summary: "Replaces the company instructions every agent reads on every run with the text below.",
          label: "Company instructions",
          diff: { label: "Company instructions", before: String(record.instructions ?? ""), after: change.instructions },
        };
      case "agent_runtime_config": {
        const values = asRecord(record.values);
        const keys = Object.keys(change.changes) as ConfigChangeRuntimeField[];
        const lines = (pick: (key: ConfigChangeRuntimeField) => unknown) =>
          keys.map((key) => `${CONFIG_CHANGE_RUNTIME_FIELD_LABELS[key]}: ${displayValue(pick(key))}`).join("\n");
        return {
          title: `Change ${agentName}'s ${keys.map((key) => CONFIG_CHANGE_RUNTIME_FIELD_LABELS[key].toLowerCase()).join(", ")}`,
          summary: `Sets ${keys.map((key) => `${CONFIG_CHANGE_RUNTIME_FIELD_LABELS[key].toLowerCase()} to ${displayValue(change.changes[key])}`).join(", ")} for ${agentName}.`,
          label: `${agentName}: runtime settings`,
          diff: { label: "Runtime settings", before: lines((key) => values[key]), after: lines((key) => change.changes[key]) },
        };
      }
    }
  }

  async function companyPrefix(companyId: string) {
    const [row] = await db.select({ issuePrefix: companies.issuePrefix }).from(companies).where(eq(companies.id, companyId));
    return row?.issuePrefix ?? null;
  }

  async function postOutcomeComment(approval: ApprovalRow, payload: ConfigChangeApprovalPayload, outcome: ConfigChangeOutcome) {
    const issueIds = payload.issueId
      ? [payload.issueId]
      : (await issueApprovals.listIssuesForApproval(approval.id)).map((issue) => issue.id);
    if (!issueIds.length) return;
    const prefix = await companyPrefix(approval.companyId);
    const link = prefix ? `/${prefix}/approvals/${approval.id}` : `/approvals/${approval.id}`;
    const headline = outcome.state === "applied"
      ? `Config change approved and applied: **${payload.title}**.`
      : outcome.state === "stale"
        ? `Config change not applied: **${payload.title}**. It's out of date.`
        : `Config change rejected: **${payload.title}**.`;
    const body = [headline, outcome.message, `[View the request](${link})`].filter(Boolean).join("\n\n");
    for (const issueId of issueIds) {
      // A system notice: the decision was the person's, the comment is Paperclip's.
      await issues.addComment(issueId, body, {}, {
        authorType: "system",
        presentation: {
          kind: "system_notice",
          tone: outcome.state === "applied" ? "success" : outcome.state === "stale" ? "warning" : "neutral",
          title: "Config change request",
          detailsDefaultOpen: false,
        },
      }).catch((error) => {
        logger.warn({ err: error, approvalId: approval.id, issueId }, "failed to post config change outcome on the task");
      });
    }
  }

  async function apply(companyId: string, change: ConfigChange, actor: ConfigChangeActor): Promise<ConfigChangeApplyResult> {
    const userId = actor.userId ?? null;
    switch (change.kind) {
      case "agent_instructions_file": {
        const agent = await getAgent(companyId, change.agentId);
        const path = instructionPath(change.path);
        if (path === deriveBundleState(agent).entryFile) {
          const target = { companyId, agentId: agent.id };
          const current = await instructionRevisions.readCurrent(target, actor);
          const receipt = await instructionRevisions.commit({
            ...target, entryFile: path, content: change.content,
            baseRevisionId: current?.revision.id ?? null, source: "board",
          }, actor);
          return { message: `Saved ${path} for ${agent.name}.`, details: { revisionId: receipt.revision.id } };
        }
        const file = await readInstructionFile(agent, path);
        await agentFiles.write({ companyId, agentId: agent.id, path, bytes: Buffer.from(change.content, "utf8"),
          baseHash: file.exists ? file.contentHash : null }, actor);
        return { message: `Saved ${path} for ${agent.name}.` };
      }
      case "agent_skills":
      case "tool_connect": {
        const port = ports[change.kind] as ConfigChangePort<typeof change.kind> | undefined;
        if (!port) throw conflict("This kind of change can't be applied right now. Try again after the server restarts.");
        return port({ companyId, change: change as never, actor });
      }
      case "company_instructions": {
        const { previous, next } = await updateCompanyInstructions(companyId, { instructions: change.instructions }, userId);
        await logActivity(db, {
          companyId, actorType: "user", actorId: userId ?? "board",
          action: "company.instructions_updated", entityType: "company", entityId: companyId,
          details: { source: "config_change_request", previousLength: previous.instructions.length, length: next.instructions.length },
        });
        return { message: "Company instructions updated." };
      }
      case "agent_runtime_config": {
        if (isBannedConfigChangeModel(change.changes.model)) throw unprocessable(`${change.changes.model} is not allowed for any agent`);
        const agent = await getAgent(companyId, change.agentId);
        const adapterConfig = { ...asRecord(agent.adapterConfig), ...change.changes };
        await agentService(db).update(agent.id, { adapterConfig }, {
          recordRevision: { createdByAgentId: null, createdByUserId: userId, source: "config_change_request" },
        });
        return { message: `Updated ${agent.name}'s runtime settings.` };
      }
    }
  }

  function payloadOf(approval: ApprovalRow): ConfigChangeApprovalPayload {
    if (approval.type !== "config_change" || !isConfigChangeApprovalPayload(approval.payload)) {
      throw unprocessable("Not a config change request");
    }
    return approval.payload;
  }

  async function finish(approval: ApprovalRow, status: "approved" | "rejected" | "stale", payload: ConfigChangeApprovalPayload,
    outcome: ConfigChangeOutcome, note: string | null | undefined) {
    const now = new Date();
    const updated = await writeApprovalChange(db, approval.companyId, (tx) => tx.update(approvals).set({
      status,
      payload: { ...payload, outcome } as unknown as Record<string, unknown>,
      decidedByUserId: outcome.byUserId,
      decisionNote: note ?? (status === "stale" ? outcome.message : null),
      decidedAt: now,
      updatedAt: now,
    }).where(eq(approvals.id, approval.id)).returning().then((rows) => rows[0]!), { approvalId: approval.id });
    await postOutcomeComment(updated, payload, outcome);
    return updated;
  }

  return {
    /**
     * Store a proposed change as a pending `config_change` approval. Throws when
     * the change is forbidden, invalid, out of the requester's scope, carries a
     * credential, or would change nothing.
     */
    async propose(companyId: string, input: unknown, requester: { agentId: string | null; userId: string | null }) {
      const rawKind = asRecord(asRecord(input).change).kind;
      const forbiddenReason = configChangeForbiddenReason(rawKind);
      if (forbiddenReason) throw unprocessable(forbiddenReason, { code: "config_change_forbidden", kind: rawKind });
      const parsed = proposeConfigChangeSchema.safeParse(input);
      if (!parsed.success) {
        throw unprocessable(parsed.error.issues.map((issue) => `${issue.path.join(".") || "request"}: ${issue.message}`).join("; "),
          { code: "config_change_invalid" });
      }
      const { change, reason, issueId } = parsed.data;
      if ([...changeTexts(change), reason].some(looksLikeSecretValue)) {
        throw unprocessable("This request looks like it contains a credential. Credentials are entered by a person in Settings, never through a change request.",
          { code: "config_change_forbidden" });
      }

      const agentIds = new Set<string>();
      if ("agentId" in change) agentIds.add(change.agentId);
      if (change.kind === "tool_connect") change.agentIds.forEach((id) => agentIds.add(id));
      const agentNames = new Map<string, string>();
      for (const id of agentIds) agentNames.set(id, (await getAgent(companyId, id)).name);
      if (requester.agentId && "agentId" in change) await assertAgentScope(companyId, requester.agentId, change.agentId);

      if (change.kind === "agent_instructions_file") {
        const agent = await getAgent(companyId, change.agentId);
        const path = instructionPath(change.path);
        const mode = agentInstructionsBundleMode(agent);
        if (mode === "external") {
          throw unprocessable(`${agent.name}'s instructions live outside Paperclip; they can't be changed through a request.`, { code: "config_change_invalid" });
        }
        if (path !== deriveBundleState(agent).entryFile && mode !== "managed") {
          throw unprocessable(`${agent.name} has no managed instructions folder yet; propose a change to its entry file instead.`, { code: "config_change_invalid" });
        }
      }

      const before = await readBefore(companyId, change);
      const described = await describe(companyId, change, before, agentNames);
      if (described.diff.before === described.diff.after && change.kind !== "tool_connect") {
        throw unprocessable("Nothing would change: the target already looks like this.", { code: "config_change_noop" });
      }
      const payload: ConfigChangeApprovalPayload = {
        configChangeVersion: 1,
        kind: change.kind,
        title: described.title,
        summary: described.summary,
        reason,
        change,
        target: { agentId: "agentId" in change ? change.agentId : null, agentName: "agentId" in change ? agentNames.get(change.agentId) ?? null : null, label: described.label },
        before,
        beforeHash: configChangeStateHash(before),
        diff: described.diff satisfies ConfigChangeDiff,
        issueId: issueId ?? null,
        requestedByAgentId: requester.agentId,
        outcome: null,
      };
      const approval = await records.create(companyId, {
        type: "config_change",
        requestedByAgentId: requester.agentId,
        requestedByUserId: requester.agentId ? null : requester.userId,
        status: "pending",
        payload: payload as unknown as Record<string, unknown>,
        decisionNote: null,
        decidedByUserId: null,
        decidedAt: null,
        updatedAt: new Date(),
      });
      if (issueId) {
        await issueApprovals.linkManyForApproval(approval.id, [issueId], {
          agentId: requester.agentId,
          userId: requester.agentId ? null : requester.userId,
        });
      }
      await logActivity(db, {
        companyId,
        actorType: requester.agentId ? "agent" : "user",
        actorId: requester.agentId ?? requester.userId ?? "unknown",
        agentId: requester.agentId,
        action: "approval.created",
        entityType: "approval",
        entityId: approval.id,
        details: { type: "config_change", kind: change.kind, issueIds: issueId ? [issueId] : [] },
      });
      return approval;
    },

    /**
     * Approve: apply exactly the stored change with the approver's authority,
     * but only if the target still matches the stored snapshot. Otherwise the
     * request becomes `stale` and nothing changes. A failed apply leaves the
     * request pending and rethrows.
     */
    async approve(approvalId: string, actor: ConfigChangeActor | null | undefined, note?: string | null) {
      if (!actor || actor.type !== "board" || !actor.userId) {
        throw forbidden("Config changes are approved by a person in Paperclip's Inbox", { code: "config_change_board_required" });
      }
      if (inFlight.has(approvalId)) throw conflict("This change is already being applied");
      inFlight.add(approvalId);
      try {
        const approval = await records.getExistingApproval(approvalId);
        const payload = payloadOf(approval);
        if (!resolvableApprovalStatuses.includes(approval.status)) {
          if (approval.status === "approved") return { approval, applied: false as const };
          throw unprocessable(`This request is already ${approval.status}`);
        }
        const now = new Date().toISOString();
        const current = await readBefore(approval.companyId, payload.change);
        if (configChangeStateHash(current) !== payload.beforeHash) {
          const outcome: ConfigChangeOutcome = {
            state: "stale",
            message: "What this change targets was edited after it was proposed, so nothing was changed. Re-read the current state and propose the change again.",
            at: now,
            byUserId: actor.userId,
          };
          const updated = await finish(approval, "stale", payload, outcome, note);
          return { approval: updated, applied: true as const };
        }
        const result = await apply(approval.companyId, payload.change, actor);
        const outcome: ConfigChangeOutcome = { state: "applied", message: result.message, at: now, byUserId: actor.userId, details: result.details };
        const updated = await finish(approval, "approved", payload, outcome, note);
        await logActivity(db, {
          companyId: approval.companyId, actorType: "user", actorId: actor.userId,
          action: "config_change.applied", entityType: "approval", entityId: approval.id,
          details: { kind: payload.kind, target: payload.target, message: result.message },
        });
        return { approval: updated, applied: true as const };
      } finally {
        inFlight.delete(approvalId);
      }
    },

    /** Reject: nothing changes. The originating task gets a comment. */
    async reject(approvalId: string, userId: string, note?: string | null) {
      const approval = await records.getExistingApproval(approvalId);
      const payload = payloadOf(approval);
      if (!resolvableApprovalStatuses.includes(approval.status)) {
        if (approval.status === "rejected") return { approval, applied: false as const };
        throw unprocessable(`This request is already ${approval.status}`);
      }
      const outcome: ConfigChangeOutcome = {
        state: "rejected",
        message: note?.trim() ? `Note: ${note.trim()}` : "Nothing was changed.",
        at: new Date().toISOString(),
        byUserId: userId,
      };
      const updated = await finish(approval, "rejected", payload, outcome, note);
      return { approval: updated, applied: true as const };
    },
  };
}
