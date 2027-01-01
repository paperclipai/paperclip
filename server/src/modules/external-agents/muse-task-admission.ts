import { createHash } from "node:crypto";
import {
  activityLog,
  agentWakeupRequests,
  agents,
  heartbeatRuns,
  issues,
  museAgentBindings as bindings,
  museIdleReceipts as idleReceipts,
  type Db,
} from "@paperclipai/db";
import type { AgentConnectionSubject, MuseCommand } from "@paperclipai/shared";
import { and, eq, isNull, sql } from "drizzle-orm";
import { isCanonicalUuid } from "../../database-id-filter.js";
import { conflict, forbidden, HttpError } from "../../errors.js";
import { logActivity, publishActivity, type ActivityPublication } from "../../services/activity-log.js";
import { authorizationService } from "../../services/authorization.js";
import { budgetServiceInTransaction } from "../../services/budgets.js";
import type { heartbeatService } from "../../services/heartbeat.js";
import { executeIssuePostCommitActions, issueService, type IssuePostCommitAction } from "../../services/issues.js";
import { assertLowTrustTaskWriteAllowed } from "../../services/low-trust-privacy.js";
import {
  assertMuseCurrentAuthority,
  assertMuseSubjectCredential,
  inspectMuseConnectionCredential,
  museIdentity,
} from "../../services/muse-identity.js";
import { externalOperationDigest } from "../../vendor/paperclip-runner/index.js";
import { externalWorkReceiptCondition, workRequestIdentity } from "./external-work-receipts.js";
import { withExternalAdmissionGuard, type ExternalAdmissionTransaction } from "./admission.js";
import {
  assertMuseBudget,
  assertMuseDirectWrite,
  musePauseRecovery,
  readPendingMuseWake,
  requireTaskClient,
} from "./muse-direct-access.js";
import {
  actorsFor,
  applyMuseDirectTaskChange,
  issueResource,
  museDirectCommentWake,
  MuseWakePermissionDenied,
  resolveMuseDirectTaskOutcome,
  type MuseDirectWake,
} from "./muse-direct.js";

type TaskCommand = Extract<
  MuseCommand,
  { command: "task.create" | "task.comment" | "task.update" | "work.request" | "turn.request" }
>;

function workKey(binding: typeof bindings.$inferSelect, id: string) {
  return `muse-work:${binding.id}:${binding.generation}:${id}`;
}

type StoredMuseRequest =
  | { source: "wake"; requestId: unknown }
  | { source: "reservation" }
  | { source: "mutation"; originalId: () => Promise<string | null> };

async function resolveStoredMuseRequest(
  suppliedId: string,
  digestFor: (id: string) => string,
  storedDigest: unknown,
  stored: StoredMuseRequest,
) {
  const requestId = workRequestIdentity(suppliedId);
  const matches = (id: unknown): id is string =>
    typeof id === "string" && workRequestIdentity(id) === requestId && digestFor(id) === storedDigest;
  if (stored.source === "wake") {
    if (matches(stored.requestId)) return stored.requestId;
  } else {
    const spellings = new Set([requestId, suppliedId]);
    if (isCanonicalUuid(requestId)) spellings.add(requestId.toUpperCase());
    for (const id of spellings) if (matches(id)) return id;
    const original = stored.source === "mutation" ? await stored.originalId() : null;
    if (matches(original)) return original;
    if (!original) {
      throw conflict(
        "Cannot match this saved request. Retry with the original UUID spelling and unchanged inputs from the Muse journal.",
        { code: "muse_reservation_conflict" },
      );
    }
  }
  throw conflict("Request ID reused with changed input.");
}

async function legacyMutationIdAtReceiptTime(
  tx: ExternalAdmissionTransaction,
  subject: AgentConnectionSubject,
  old: typeof idleReceipts.$inferSelect,
  action: TaskCommand["command"],
  issueId: string,
) {
  const [event, duplicate] = await tx.select({ requestId: sql<string | null>`${activityLog.details}->>'requestId'` })
    .from(activityLog)
    .innerJoin(idleReceipts, and(eq(idleReceipts.id, old.id), eq(idleReceipts.companyId, activityLog.companyId),
      eq(idleReceipts.createdAt, activityLog.createdAt)))
    .where(and(eq(activityLog.companyId, subject.companyId), eq(activityLog.agentId, subject.agentId),
      eq(activityLog.actorType, "agent"), eq(activityLog.actorId, subject.agentId), eq(activityLog.action, `muse.${action}`),
      eq(activityLog.entityType, "issue"), eq(activityLog.entityId, issueId),
      sql`${activityLog.details}->>'authorizingUserId' = ${subject.authorizingUserId}`))
    .limit(2);
  return duplicate ? null : event?.requestId ?? null;
}

class MuseAdmissionContended extends HttpError {
  constructor() {
    super(503, "Muse connection is busy. Retry with the same request ID.", {
      code: "muse_admission_contended",
      retryable: true,
    });
  }
}
type Task = typeof issues.$inferSelect;
type TaskAuthority = {
  connectionResource(): string;
  subjectContext(subject: AgentConnectionSubject, ready?: boolean): Promise<{
    binding: typeof bindings.$inferSelect;
    agent: { companyPrefix: string };
  }>;
  directTask(subject: AgentConnectionSubject, id: string, db?: Db | ExternalAdmissionTransaction): Promise<Task>;
  taskUrl(prefix: string, issue: Pick<Task, "id" | "identifier">): string;
  heartbeat(): Promise<Pick<ReturnType<typeof heartbeatService>, "wakeup">>;
};

/** Share one durable request namespace across direct task effects and managed work. */
export async function admitMuseTask(
  db: Db,
  subject: AgentConnectionSubject,
  command: TaskCommand,
  authority: TaskAuthority,
): Promise<Record<string, unknown>> {
  const { connectionResource, subjectContext, directTask, taskUrl, heartbeat } = authority;
  const identity = museIdentity(db);
  const requestId = workRequestIdentity(command.requestId);
  return command.command === "work.request" || command.command === "turn.request"
    ? requestWork(subject, command)
    : (await idleMutation(subject, command)).outcome;

  async function authorizeIdleMutation(s: AgentConnectionSubject) {
    const readSetupState = () =>
      db
        .select({
          bindingStatus: bindings.status,
          revokedAt: bindings.revokedAt,
          verifiedReplyAt: bindings.verifiedReplyAt,
          agentStatus: agents.status,
          lifecycleState: agents.lifecycleState,
          lifecycleHolds: agents.lifecycleHolds,
        })
        .from(bindings)
        .innerJoin(agents, and(eq(agents.id, bindings.agentId), eq(agents.companyId, bindings.companyId)))
        .where(
          and(
            eq(bindings.id, s.bindingId),
            eq(bindings.companyId, s.companyId),
            eq(bindings.agentId, s.agentId),
            eq(bindings.generation, s.generation),
            eq(bindings.operatorId, s.authorizingUserId),
          ),
        )
        .limit(1);
    type SetupState = Awaited<ReturnType<typeof readSetupState>>[number];
    const isShortInviteSetup = (state: SetupState | undefined) =>
      !!state &&
      state.bindingStatus === "ready" &&
      state.revokedAt === null &&
      state.verifiedReplyAt !== null &&
      state.agentStatus === "paused" &&
      (state.lifecycleState === "preparing" || state.lifecycleState === "verifying") &&
      state.lifecycleHolds.length === 0;
    const isLifecycleReady = (state: SetupState | undefined) =>
      !!state &&
      state.bindingStatus === "ready" &&
      state.revokedAt === null &&
      state.verifiedReplyAt !== null &&
      state.agentStatus !== "paused" &&
      state.lifecycleState === "ready" &&
      state.lifecycleHolds.length === 0;
    try {
      await subjectContext(s);
      return;
    } catch (error) {
      if (!(error instanceof HttpError) || error.status !== 403) throw error;
      // Only inspect lifecycle setup after the ordinary authority path has
      // denied the request. Successful idle mutations incur no added query.
      const [initial] = await readSetupState();
      if (!isShortInviteSetup(initial)) {
        if (isLifecycleReady(initial)) {
          await subjectContext(s);
          return;
        }
        throw error;
      }
      // Confirm the exact credential, feature state, company membership and
      // verified binding while allowing only this setup lifecycle state.
      await subjectContext(s, false);
      let pauseMs = 50;
      const deadline = Date.now() + 1_000;
      while (Date.now() < deadline) {
        const remainingMs = deadline - Date.now();
        await new Promise<void>((resolve) => setTimeout(resolve, Math.min(pauseMs, remainingMs)));
        pauseMs = Math.min(350, pauseMs * 2);
        const [current] = await readSetupState();
        if (!isShortInviteSetup(current)) {
          // Re-run the normal authority path after setup, or fail immediately if
          // the binding was fenced / the agent was paused for another reason.
          await subjectContext(s);
          return;
        }
      }
      throw new HttpError(503, "Muse invitation setup is still completing. Retry this request shortly.", {
        retryable: true,
      });
    }
  }
  async function authorizeTaskEffect(
    tx: ExternalAdmissionTransaction,
    s: AgentConnectionSubject,
    issue: typeof issues.$inferSelect,
    action: "issue:comment" | "issue:mutate" | "tasks:assign",
  ) {
    const authorization = authorizationService(tx);
    const resource = issueResource(issue);
    const actors = actorsFor(s);
    const scope = {
      issueId: issue.id,
      projectId: issue.projectId,
      parentIssueId: issue.parentId,
      assigneeAgentId: issue.assigneeAgentId,
      assigneeUserId: issue.assigneeUserId,
    };
    for (const actor of actors) {
      const decision = await authorization.decide({ actor, action, resource, scope });
      if (!decision.allowed) throw forbidden(decision.explanation);
    }
    if (action === "issue:comment")
      await assertLowTrustTaskWriteAllowed(tx as unknown as Db, s.companyId, issue, actors[0]);
  }

  async function authorizeQueuedTask(tx: ExternalAdmissionTransaction, s: AgentConnectionSubject, issueId: string) {
    // The queue already holds the recipient task lock. A pending intent is
    // not permission to enqueue after disconnect, reassignment or a grant loss.
    const scope = and(
      eq(bindings.companyId, s.companyId),
      eq(bindings.agentId, s.agentId),
      eq(bindings.id, s.bindingId),
      eq(bindings.generation, s.generation),
      isNull(bindings.revokedAt),
    );
    // Reciprocal comments can each hold the other receiver's binding lock.
    // Never wait for the sender while holding the recipient. A busy row can
    // only lead to a retry, never to admission using the unlocked snapshot.
    const [current] = await tx.select().from(bindings).where(scope).for("share", { skipLocked: true });
    if (!current && (await tx.select({ id: bindings.id }).from(bindings).where(scope)).length) {
      throw new MuseAdmissionContended();
    }
    if (!current || !(await identity.enabled(tx))) throw forbidden("Muse connection authority is unavailable.");
    await assertMuseSubjectCredential(tx, s, s.credentialSource === "oauth" ? connectionResource() : undefined);
    const agent = await assertMuseCurrentAuthority(tx, current);
    const issue = await directTask(s, issueId, tx);
    if (
      !agent.noLifecycleHolds ||
      agent.lifecycleState !== "ready" ||
      (await budgetServiceInTransaction(tx as unknown as Db).getInvocationBlock(s.companyId, s.agentId, {
        projectId: issue.projectId,
      }))
    ) {
      throw forbidden("Muse cannot schedule work while paused or over budget.");
    }
    return issue;
  }

  async function authorizeWake(tx: ExternalAdmissionTransaction, s: AgentConnectionSubject, wake: MuseDirectWake) {
    const issue = await authorizeQueuedTask(tx, s, wake.issue.id);
    try {
      await authorizeTaskEffect(tx, s, issue, wake.mutation === "comment" ? "issue:comment" : "tasks:assign");
      if (wake.mutation === "update") await authorizeTaskEffect(tx, s, issue, "issue:mutate");
    } catch (error) {
      if (error instanceof HttpError && error.status === 403) throw new MuseWakePermissionDenied();
      throw error;
    }
  }

  async function idleMutation(
    s: AgentConnectionSubject,
    input: Extract<MuseCommand, { command: "task.create" | "task.comment" | "task.update" | "work.request" }>,
    assignToSelf = false,
  ) {
    await authorizeIdleMutation(s);
    const c = { ...input, requestId };
    const digestFor = (id: string) => externalOperationDigest("tool", {
      command: { ...c, requestId: id }, ...(assignToSelf ? { assigneeAgentId: s.agentId } : {}),
    });
    const publications: ActivityPublication[] = [];
    const postCommitActions: IssuePostCommitAction[] = [];
    const result = await db.transaction(async (tx) => {
      // Task lock precedes admission and binding. Parent creation locks its
      // existing parent first; new issue rows cannot be owned by another tx.
      if (c.command === "task.create")
        await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`issue-privacy-tree:${s.companyId}`},0))`);
      const issueId = c.command === "task.create" ? c.parentId : c.issueId;
      if (issueId)
        await tx
          .select({ id: issues.id })
          .from(issues)
          .where(and(eq(issues.id, issueId), eq(issues.companyId, s.companyId)))
          .for("update");
      return withExternalAdmissionGuard(tx, s.companyId, s.agentId, async () => {
        const [b] = await tx
          .select()
          .from(bindings)
          .where(
            and(
              eq(bindings.id, s.bindingId),
              eq(bindings.companyId, s.companyId),
              eq(bindings.agentId, s.agentId),
              eq(bindings.generation, s.generation),
              isNull(bindings.revokedAt),
            ),
          )
          .for("update");
        if (!b) throw forbidden("Muse binding was fenced.");
        if (!(await identity.enabled(tx))) throw forbidden("Muse is disabled for new work.");
        await assertMuseSubjectCredential(tx, s, s.credentialSource === "oauth" ? connectionResource() : undefined);
        const agent = await assertMuseCurrentAuthority(tx, b);
        if (
          (await inspectMuseConnectionCredential(tx, b, b.grantId ? connectionResource() : undefined)).state !==
          "active"
        )
          throw forbidden("Muse credential authority is unavailable.");
        const [old] = await tx
          .select()
          .from(idleReceipts)
          .where(
            and(
              eq(idleReceipts.bindingId, b.id),
              eq(idleReceipts.bindingGeneration, b.generation),
              eq(idleReceipts.requestId, c.requestId),
            ),
          );
        if (old) {
          if (old.companyId !== s.companyId || typeof old.outcome.issueId !== "string")
            throw forbidden("Invalid Muse receipt.");
          const { _pendingWake, ...outcome } = old.outcome;
          const wake = readPendingMuseWake(_pendingWake, c.command, requestId, outcome);
          const savedIssueId = old.outcome.issueId;
          const stored: StoredMuseRequest = wake
            ? { source: "wake", requestId: wake.requestId }
            : c.command === "work.request"
              ? { source: "reservation" }
              : { source: "mutation", originalId: () => legacyMutationIdAtReceiptTime(tx, s, old, c.command, savedIssueId) };
          const savedId = await resolveStoredMuseRequest(input.requestId, digestFor, old.digest, stored);
          await directTask(s, savedIssueId, tx);
          return { outcome, wake, requestId: savedId, digest: old.digest };
        }
        // Older work requests predate the shared reservation. Do not let a
        // direct write or a turn reuse one of their durable scheduler keys.
        const [legacy] = await tx
          .select({ id: agentWakeupRequests.id })
          .from(agentWakeupRequests)
          .where(externalWorkReceiptCondition(b, workKey(b, requestId)))
          .limit(1);
        if (legacy) throw conflict("Request ID reused with changed input.");
        const digest = digestFor(requestId);
        if (c.command === "work.request") {
          const issue = await directTask(s, c.issueId, tx);
          assertWorkTarget(s, issue);
          const outcome: Record<string, unknown> = { status: "reserved", issueId: issue.id };
          await tx
            .insert(idleReceipts)
            .values({
              companyId: s.companyId,
              bindingId: b.id,
              bindingGeneration: b.generation,
              requestId: c.requestId,
              digest,
              outcome,
            });
          return { outcome, wake: null, requestId, digest };
        }
        if (
          c.command === "task.update" ||
          (c.command === "task.create" &&
            [c.status, c.priority, c.assigneeAgentId, c.assigneeUserId].some((value) => value !== undefined))
        ) {
          requireTaskClient(b);
        }
        await assertMuseDirectWrite(tx, s, agent);
        let outcome: Record<string, unknown>;
        let wake: MuseDirectWake | null;
        if (c.command === "task.comment") {
          const issue = await directTask(s, c.issueId, tx);
          await authorizeTaskEffect(tx, s, issue, "issue:comment");
          await assertMuseBudget(tx, s, issue.projectId);
          const comment = await issueService(db).addComment(
            c.issueId,
            c.body,
            { agentId: s.agentId, onBehalfOfUserId: s.authorizingUserId },
            undefined,
            tx,
          );
          outcome = {
            status: "commented",
            issueId: c.issueId,
            commentId: comment.id,
            url: taskUrl(agent.companyPrefix, issue),
          };
          wake = museDirectCommentWake(s, issue, c.requestId, comment.id);
        } else {
          const change = await applyMuseDirectTaskChange(tx, s, c, {
            assertIssue: (id) => directTask(s, id, tx),
            assignToSelf,
            publications,
            postCommitActions,
          });
          outcome = {
            ...change.outcome,
            url: taskUrl(agent.companyPrefix, {
              id: change.outcome.issueId,
              identifier: change.outcome.identifier,
            }),
          };
          wake = change.wake;
        }
        const stored = wake ? { ...outcome, _pendingWake: { version: 1, wake } } : outcome;
        await tx
          .insert(idleReceipts)
          .values({
            companyId: s.companyId,
            bindingId: b.id,
            bindingGeneration: b.generation,
            requestId: c.requestId,
            digest,
            outcome: stored,
          });
        await logActivity(
          tx as unknown as Db,
          {
            companyId: s.companyId,
            actorType: "agent",
            actorId: s.agentId,
            agentId: s.agentId,
            responsibleUserIdOverride: s.authorizingUserId,
            action: `muse.${c.command}`,
            entityType: "issue",
            entityId: String(outcome.issueId),
            details: { authorizingUserId: s.authorizingUserId, requestId: c.requestId },
          },
          publications,
        );
        return { outcome, wake, requestId, digest };
      });
    });
    publications.forEach(publishActivity);
    await executeIssuePostCommitActions(db, postCommitActions);
    const outcome = await resolveMuseDirectTaskOutcome(db, heartbeat, s, result.digest, result, (tx, wake) => authorizeWake(tx, s, wake));
    return { outcome, requestId: result.requestId };
  }
  function assertWorkTarget(s: AgentConnectionSubject, issue: Pick<typeof issues.$inferSelect, "status" | "assigneeAgentId">) {
    if (issue.assigneeAgentId !== s.agentId || !["todo", "in_progress"].includes(issue.status)) {
      throw conflict("Request work only for an eligible task assigned to this Muse agent.");
    }
  }
  async function requestWork(
    s: AgentConnectionSubject,
    c: Extract<MuseCommand, { command: "work.request" | "turn.request" }>,
  ) {
    const { binding: b, agent } = await subjectContext(s);
    const digestFor = (id: string) => externalOperationDigest("tool", { command: { ...c, requestId: id } });
    const condition = externalWorkReceiptCondition(b, workKey(b, requestId));
    const receipt = async () => {
      const [row, duplicate] = await db.select().from(agentWakeupRequests).where(condition).limit(2);
      if (duplicate) throw conflict("Multiple Muse receipts match this request ID. Check the original runs in Paperclip.");
      return row;
    };
    const replay = async (row: typeof agentWakeupRequests.$inferSelect) => {
      const issueId = c.command === "work.request" ? c.issueId : row.payload?.issueId;
      const savedId = await resolveStoredMuseRequest(c.requestId, digestFor, row.payload?.museRequestDigest, {
        source: "wake", requestId: row.payload?.museRequestId,
      });
      if (
        typeof issueId !== "string" ||
        !isCanonicalUuid(issueId) ||
        row.source !== "assignment" ||
        row.requestedByActorType !== "agent" ||
        row.requestedByActorId !== s.agentId ||
        row.payload?.issueId !== issueId ||
        row.idempotencyKey !== workKey(b, savedId) ||
        row.payload?.museBindingId !== b.id ||
        row.payload?.museBindingGeneration !== b.generation
      )
        throw conflict("Request ID reused with changed input.");
      const task = await directTask(s, issueId);
      if (row.status === "skipped" && row.reason === "issue_tree_hold_active") {
        return { status: "admission_failed", issueId, runId: row.runId, admissionStatus: row.status,
          reason: row.reason, url: taskUrl(agent.companyPrefix, task), recovery: musePauseRecovery };
      }
      if (["skipped", "cancelled", "failed"].includes(row.status)) {
        return { status: "admission_failed", issueId, runId: row.runId, admissionStatus: row.status };
      }
      const [run] = row.runId
        ? await db
            .select({ status: heartbeatRuns.status })
            .from(heartbeatRuns)
            .where(
              and(
                eq(heartbeatRuns.id, row.runId),
                eq(heartbeatRuns.companyId, s.companyId),
                eq(heartbeatRuns.agentId, s.agentId),
              ),
            )
        : [];
      if (run && ["failed", "cancelled", "timed_out"].includes(run.status))
        return { status: "admission_failed", issueId, runId: row.runId, admissionStatus: run.status };
      return { status: "requested", issueId, runId: row.runId };
    };
    // A retry reads its original receipt even after task completion. It never
    // creates fresh admission authority or a replacement run.
    const prior = await receipt();
    if (prior) return replay(prior);
    // Reserve the same namespace as direct effects before creating anything.
    // New work gets a single self-assigned intake. Existing work has no intake.
    const reservation =
      c.command === "turn.request"
        ? await idleMutation(
            s,
            {
              version: 1,
              command: "task.create",
              requestId: c.requestId,
              title: c.prompt.slice(0, 500),
              description: c.prompt,
            },
            true,
          )
        : await idleMutation(s, c);
    const issueId = String(reservation.outcome.issueId);
    const concurrent = await receipt();
    if (concurrent) return replay(concurrent);
    const issue = await directTask(s, issueId);
    assertWorkTarget(s, issue);
    const requestKey = workKey(b, reservation.requestId);
    const requestDigest = digestFor(reservation.requestId);
    const hex = createHash("sha256").update(requestKey).digest("hex");
    const receiptId = `${hex.slice(0, 8)}-${hex.slice(8, 12)}-8${hex.slice(13, 16)}-${((parseInt(hex[16]!, 16) & 3) | 8).toString(16)}${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
    try {
      // The existing wake receipt PK reserves identity in the same transaction
      // as its queued run, including requests competing under different issues.
      const scheduler = await heartbeat();
      const options: NonNullable<Parameters<typeof scheduler.wakeup>[1]> = {
        source: "assignment",
        triggerDetail: "system",
        reason: "issue_assigned",
        payload: {
          issueId,
          museRequestId: reservation.requestId,
          museBindingId: b.id,
          museBindingGeneration: b.generation,
          museRequestDigest: requestDigest,
        },
        contextSnapshot: { issueId },
        idempotencyKey: requestKey,
        requestedByActorType: "agent",
        requestedByActorId: s.agentId,
        allowRunCoalescing: false,
        durableMuseRequest: {
          id: receiptId,
          companyId: s.companyId,
          agentId: s.agentId,
          issueId,
          requestId: reservation.requestId,
          idempotencyKey: requestKey,
          requestedAt: new Date(),
          bindingId: b.id,
          bindingGeneration: b.generation,
          requestDigest,
          authorize: async (tx, beforeSkip) => {
            const current = await authorizeQueuedTask(tx, s, issueId);
            assertWorkTarget(s, beforeSkip ?? current);
          },
        },
      };
      // Another copy of the same turn may briefly hold the binding while
      // reading its intake. Wait only after the queue transaction rolled back,
      // never under recipient locks or on an unknown dispatch outcome.
      const delays = [20, 50, 100, 200, 400];
      for (let attempt = 0; ; attempt++) {
        try {
          await scheduler.wakeup(s.agentId, options);
          break;
        } catch (error) {
          if (!(error instanceof MuseAdmissionContended) || attempt >= delays.length) throw error;
          await new Promise<void>((resolve) => setTimeout(resolve, delays[attempt]));
          const winner = await receipt();
          if (winner) return replay(winner);
        }
      }
      const reserved = await receipt();
      if (reserved) return replay(reserved);
      throw new HttpError(503, "Muse admission is unresolved. Retry with the same request ID.", {
        code: "muse_admission_unresolved",
        retryable: true,
      });
    } catch (error) {
      // Replay only this reservation's unique-key race, never an unrelated DB
      // failure or an uncertain native effect.
      let cause: unknown = error;
      for (let depth = 0; depth < 5 && cause && typeof cause === "object"; depth++) {
        if ((cause as { code?: string }).code === "23505") {
          const reserved = await receipt();
          if (reserved?.id === receiptId) return replay(reserved);
          break;
        }
        cause = (cause as { cause?: unknown }).cause;
      }
      throw error;
    }
  }
}
