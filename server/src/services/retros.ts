import { and, count, desc, eq, gte, inArray, isNull, lt, or, sql } from "drizzle-orm";
import {
  agents, companySkills, heartbeatRuns, issueComments, issues, projects,
  retroChangeBatches, retroPrompts, retroSuggestions, retros, type Db,
} from "@paperclipai/db";
import { DEFAULT_RETRO_PROMPT, type RetroDecision, type RetroDetail } from "@paperclipai/shared";
import { sha256HexOfBytes } from "@paperclipai/shared/portability-hash";
import { conflict, notFound, unprocessable } from "../errors.js";
import { logActivity } from "./activity-log.js";
import { agentInstructionRevisionService } from "./agent-instruction-revisions.js";
import { agentInstructionsBundleMode, deriveBundleState } from "./agent-instructions.js";
import type { AuthorizationActor } from "./authorization.js";
import { builtInAgentService } from "./built-in-agents.js";
import { queueIssueAssignmentWakeup, type IssueAssignmentWakeupDeps } from "./issue-assignment-wakeup.js";
import { issueService } from "./issues.js";
import { analyzeRetro, integrateRetroGuidance, parseRetroAnswer, retroAgentPrompt, type RetroProposal, type RetroRun } from "./retro-analysis.js";
import { unifiedLineDiff } from "./skill-update-diff.js";

type Retro = typeof retros.$inferSelect;
type Suggestion = typeof retroSuggestions.$inferInsert;
type Actor = AuthorizationActor & { type: "board"; userId: string };
const WEEK_MS = 7 * 24 * 60 * 60 * 1_000;
const GENERATION_DEADLINE_MS = 30 * 60_000;
const ACTIVE_AGENT_STATES = ["idle", "running", "active", "error"];
const SUMMARY = {
  id: retros.id, sinceAt: retros.sinceAt, untilAt: retros.untilAt, status: retros.status,
  error: retros.error, runCount: retros.runCount, issueCount: retros.issueCount,
};
const PUBLIC_SUGGESTION = {
  id: retroSuggestions.id, agentId: retroSuggestions.agentId, kind: retroSuggestions.kind,
  targetPath: retroSuggestions.targetPath, title: retroSuggestions.title, why: retroSuggestions.why,
  severity: retroSuggestions.severity, occurrences: retroSuggestions.occurrences, diff: retroSuggestions.diff,
  baseRef: retroSuggestions.baseRef, decision: retroSuggestions.decision, batchId: retroSuggestions.batchId,
};
const runIssueId = sql<string | null>`coalesce(${heartbeatRuns.issueId}::text, ${heartbeatRuns.nativeIssueId}::text,
  nullif(${heartbeatRuns.contextSnapshot}->>'issueId', ''), nullif(${heartbeatRuns.contextSnapshot}->>'taskId', ''))`;

function retroScope(companyId: string, id: string) {
  return and(eq(retros.companyId, companyId), eq(retros.id, id));
}

function suggestionScope(companyId: string, retroId: string) {
  return and(eq(retroSuggestions.companyId, companyId), eq(retroSuggestions.retroId, retroId));
}

function batchScope(companyId: string, retroId: string) {
  return and(eq(retroChangeBatches.companyId, companyId), eq(retroChangeBatches.retroId, retroId));
}

export function retroService(db: Db, heartbeat: IssueAssignmentWakeupDeps) {
  const instructions = agentInstructionRevisionService(db);
  const tasks = issueService(db);

  async function audit(tx: Db, companyId: string, actorId: string, action: string, entityId: string, details?: Record<string, unknown>) {
    await logActivity(tx, { companyId, actorType: "user", actorId, action: `retro.${action}`, entityType: "retro", entityId, details });
  }

  async function gather(retro: Retro): Promise<RetroRun[]> {
    return db.select({
      id: heartbeatRuns.id, agentId: heartbeatRuns.agentId, name: agents.name, issueId: issues.id,
      status: heartbeatRuns.status, errorCode: heartbeatRuns.errorCode, exitCode: heartbeatRuns.exitCode,
      retryOfRunId: heartbeatRuns.retryOfRunId, retryAttempt: heartbeatRuns.scheduledRetryAttempt,
      durationMs: sql<number>`greatest(0, extract(epoch from (${heartbeatRuns.finishedAt} - coalesce(${heartbeatRuns.startedAt}, ${heartbeatRuns.createdAt}))) * 1000)`.mapWith(Number),
    }).from(heartbeatRuns)
      .innerJoin(agents, and(eq(agents.id, heartbeatRuns.agentId), eq(agents.companyId, retro.companyId)))
      .leftJoin(issues, and(eq(issues.companyId, retro.companyId), sql`${issues.id}::text = ${runIssueId}`))
      .leftJoin(projects, and(eq(projects.id, issues.projectId), eq(projects.companyId, retro.companyId)))
      .where(and(
        eq(heartbeatRuns.companyId, retro.companyId),
        gte(heartbeatRuns.finishedAt, retro.sinceAt), lt(heartbeatRuns.finishedAt, retro.untilAt),
        inArray(heartbeatRuns.status, ["succeeded", "failed", "timed_out", "interrupted", "cancelled"]),
        or(
          and(isNull(runIssueId), eq(heartbeatRuns.scopeKind, "company")),
          and(eq(issues.visibility, "open"), isNull(issues.privacyParentIssueId), isNull(issues.privacyRootIssueId), isNull(issues.hiddenAt),
            or(isNull(issues.projectId), eq(projects.visibility, "open"))),
        ),
      )).orderBy(desc(heartbeatRuns.finishedAt), desc(heartbeatRuns.id));
  }

  function targets(companyId: string) {
    return db.select().from(agents).where(and(eq(agents.companyId, companyId), inArray(agents.status, ACTIVE_AGENT_STATES)));
  }

  function skillScope(companyId: string) {
    return and(eq(companySkills.companyId, companyId),
      eq(companySkills.sharingScope, "company"), isNull(companySkills.accessSourceId));
  }

  async function prompt(companyId: string) {
    const [row] = await db.select().from(retroPrompts).where(eq(retroPrompts.companyId, companyId));
    return row?.prompt ?? DEFAULT_RETRO_PROMPT;
  }

  async function materialize(retro: Retro, actor: Actor, proposals: RetroProposal[]) {
    const skillIds = proposals.flatMap(proposal => proposal.skillId ?? []);
    const [agentRows, skillRows] = await Promise.all([
      targets(retro.companyId),
      skillIds.length > 0 ? db.select({
        id: companySkills.id, slug: companySkills.slug, markdown: companySkills.markdown, currentVersionId: companySkills.currentVersionId,
      }).from(companySkills).where(and(skillScope(retro.companyId), inArray(companySkills.id, skillIds))) : [],
    ]);
    const seen = new Set<string>();
    const rows: Suggestion[] = [];
    for (const proposal of proposals) {
      if (rows.length === 5) break;
      const agent = agentRows.find(item => item.id === proposal.agentId);
      if (!agent || (retro.inputs && !retro.inputs.agentIds.includes(agent.id))) continue;
      const skill = proposal.skillId ? skillRows.find(item => item.id === proposal.skillId) : undefined;
      if (proposal.skillId && (!skill || !retro.inputs?.eligibleSkillIds.includes(skill.id))) continue;
      if (!skill && agentInstructionsBundleMode(agent) === "external") continue;
      const key = skill?.id ?? agent.id;
      if (seen.has(key)) continue;
      const state = deriveBundleState(agent);
      const snapshot = skill ? null : await instructions.readCurrent({ companyId: retro.companyId, agentId: agent.id }, actor);
      const base = skill?.markdown ?? snapshot?.content ?? "";
      const replacement = integrateRetroGuidance(base, proposal.change);
      const patch = unifiedLineDiff(base, replacement);
      if (!patch) continue;
      const targetPath = skill ? `skills/${skill.slug}/SKILL.md` : snapshot?.revision.entryFile ?? state.entryFile;
      seen.add(key);
      rows.push({
        companyId: retro.companyId, retroId: retro.id, agentId: agent.id, skillId: skill?.id,
        kind: skill ? "skill" : "prompt", targetPath, title: proposal.title, why: proposal.why,
        severity: proposal.severity, occurrences: proposal.runIds.length,
        diff: `--- a/${targetPath}\n+++ b/${targetPath}\n${patch}`,
        baseRef: skill?.currentVersionId ?? snapshot?.revision.id ?? (skill ? sha256HexOfBytes(Buffer.from(base)) : "new file"),
        baseHash: skill ? sha256HexOfBytes(Buffer.from(base)) : snapshot?.revision.id ?? null,
        replacement,
      });
    }
    return rows;
  }

  async function finish(retro: Retro, actor: Actor, proposals: Suggestion[], error: string | null = null) {
    await db.transaction(async tx => {
      const [updated] = await tx.update(retros).set({ status: error ? "failed" : "completed", error })
        .where(and(retroScope(retro.companyId, retro.id), eq(retros.status, "running"))).returning({ id: retros.id });
      if (!updated) return;
      if (proposals.length) await tx.insert(retroSuggestions).values(proposals);
      await audit(tx as unknown as Db, retro.companyId, actor.userId, error ? "failed" : "completed", retro.id);
    });
  }

  async function reconcile(retro: Retro, actor: Actor) {
    if (retro.status !== "running") return;
    if (retro.generationIssueId && retro.reviewerId) {
      const [task] = await db.select({ status: issues.status }).from(issues)
        .where(and(eq(issues.companyId, retro.companyId), eq(issues.id, retro.generationIssueId)));
      if (task?.status === "done") {
        const comments = await db.select({ body: issueComments.body }).from(issueComments)
          .where(and(eq(issueComments.companyId, retro.companyId), eq(issueComments.issueId, retro.generationIssueId),
            eq(issueComments.authorAgentId, retro.reviewerId), isNull(issueComments.deletedAt)))
          .orderBy(desc(issueComments.createdAt)).limit(10);
        const runs = await gather(retro);
        for (const { body } of comments) {
          let proposals: RetroProposal[];
          try {
            proposals = parseRetroAnswer(body, runs);
          } catch {
            continue;
          }
          let prepared: Suggestion[];
          try {
            prepared = await materialize(retro, actor, proposals);
          } catch {
            await finish(retro, actor, [], "Paperclip could not prepare the proposed diffs. Generate the retro again.");
            return;
          }
          await finish(retro, actor, prepared);
          return;
        }
        await finish(retro, actor, [], "The retro agent finished without a valid JSON answer.");
        return;
      }
      if (!task || ["blocked", "cancelled"].includes(task.status)) {
        await finish(retro, actor, [], "The retro agent could not complete the review.");
        return;
      }
    }
    if (Date.now() - retro.untilAt.getTime() > GENERATION_DEADLINE_MS) {
      await finish(retro, actor, [], "Retro generation did not finish within 30 minutes.");
    }
  }

  async function start(companyId: string, actor: Actor) {
    const [active] = await db.select().from(retros).where(and(eq(retros.companyId, companyId), eq(retros.status, "running")));
    if (active) await reconcile(active, actor);
    const untilAt = new Date();
    const retro = await db.transaction(async tx => {
      const [row] = await tx.insert(retros).values({ companyId, untilAt, sinceAt: new Date(untilAt.getTime() - WEEK_MS) })
        .onConflictDoNothing().returning();
      if (!row) throw conflict("A retro is already running.");
      await tx.insert(retroPrompts).values({ companyId, prompt: DEFAULT_RETRO_PROMPT }).onConflictDoNothing();
      await audit(tx as unknown as Db, companyId, actor.userId, "generated", row.id);
      return row;
    });
    try {
      const runs = await gather(retro);
      const analysis = analyzeRetro(runs);
      const [builtIn, ownerPrompt, agentRows] = await Promise.all([
        builtInAgentService(db).get(companyId, "reflection-coach"), prompt(companyId), targets(companyId),
      ]);
      const agentsWithRuns = new Set(analysis.agents.map(stats => stats.agentId));
      const eligibleAgents = agentRows.filter(agent =>
        agent.id !== builtIn.agentId && agentInstructionsBundleMode(agent) !== "external" && agentsWithRuns.has(agent.id));
      const counts = { agents: analysis.agents, runCount: runs.length, issueCount: new Set(runs.flatMap(run => run.issueId ?? [])).size };
      await db.update(retros).set(counts).where(retroScope(companyId, retro.id));
      if (!runs.length || builtIn.status !== "ready" || !builtIn.agentId) {
        await finish(retro, actor, await materialize(retro, actor, analysis.proposals));
      } else {
        const reviewerId = builtIn.agentId;
        const listedSkills = await db.select({ id: companySkills.id, slug: companySkills.slug }).from(companySkills)
          .where(skillScope(companyId)).orderBy(companySkills.slug, companySkills.id).limit(100);
        const task = await db.transaction(async tx => {
          const issue = await tasks.create(companyId, {
            title: "Generate retro",
            description: retroAgentPrompt(ownerPrompt, runs, analysis.proposals, {
              agents: eligibleAgents.map(({ id, name }) => ({ id, name })),
              skills: listedSkills.map(({ id, slug }) => ({ id, slug })),
            }),
            assigneeAgentId: reviewerId, status: "todo", priority: "medium",
            hiddenAt: new Date(), visibility: "private", createdByUserId: actor.userId, idempotencyKey: `retro:${retro.id}`,
          }, tx);
          await tx.update(retros).set({
            generationIssueId: issue.id, reviewerId,
            inputs: { agentIds: eligibleAgents.map(agent => agent.id), eligibleSkillIds: listedSkills.map(skill => skill.id) },
          }).where(retroScope(companyId, retro.id));
          return issue;
        });
        const queued = await queueIssueAssignmentWakeup({
          heartbeat, issue: task, reason: "retro_generation_requested", mutation: "retro.generate", contextSource: "retros",
          requestedByActorType: "user", requestedByActorId: actor.userId, requestedByActorCompanyId: companyId, rethrowOnError: true,
        });
        if (!queued) await finish(retro, actor, [], "The retro agent could not be started.");
      }
    } catch (error) {
      const message = error instanceof Error && "status" in error && Number(error.status) < 500 ? error.message : "Paperclip could not prepare the retro. Try generating it again.";
      await finish(retro, actor, [], message);
    }
    return { id: retro.id };
  }

  async function list(companyId: string, actor: Actor) {
    const [active] = await db.select().from(retros).where(and(eq(retros.companyId, companyId), eq(retros.status, "running")));
    if (active) await reconcile(active, actor);
    const [rows, savedPrompt, pending] = await Promise.all([
      db.select(SUMMARY).from(retros).where(eq(retros.companyId, companyId)).orderBy(desc(retros.untilAt)),
      prompt(companyId),
      pendingCount(companyId),
    ]);
    return { retros: rows, prompt: savedPrompt, pending };
  }

  async function pendingCount(companyId: string) {
    const [row] = await db.select({ value: count() }).from(retroSuggestions)
      .where(and(eq(retroSuggestions.companyId, companyId), eq(retroSuggestions.decision, "pending")));
    return row?.value ?? 0;
  }

  async function detail(companyId: string, id: string): Promise<RetroDetail> {
    const [retro] = await db.select({ agents: retros.agents }).from(retros).where(retroScope(companyId, id));
    if (!retro) throw notFound("Retro not found.");
    const [suggestions, batches] = await Promise.all([
      db.select(PUBLIC_SUGGESTION).from(retroSuggestions).where(suggestionScope(companyId, id)).orderBy(retroSuggestions.title),
      db.select({
        id: retroChangeBatches.id, title: retroChangeBatches.title, status: retroChangeBatches.status, error: retroChangeBatches.error,
        issueId: retroChangeBatches.issueId, diff: retroChangeBatches.diff,
      }).from(retroChangeBatches).where(batchScope(companyId, id)).orderBy(retroChangeBatches.createdAt, retroChangeBatches.id),
    ]);
    return { agents: retro.agents, suggestions, batches };
  }

  async function lockedRetro(tx: Parameters<Parameters<Db["transaction"]>[0]>[0], companyId: string, id: string) {
    const [retro] = await tx.select().from(retros).where(retroScope(companyId, id)).for("update");
    if (!retro) throw notFound("Retro not found.");
    if (retro.status === "running") throw conflict("Wait for generation to finish.");
    return retro;
  }

  async function savePrompt(companyId: string, actor: Actor, value: string) {
    await db.transaction(async tx => {
      await tx.insert(retroPrompts).values({ companyId, prompt: value }).onConflictDoUpdate({ target: retroPrompts.companyId, set: { prompt: value } });
      await audit(tx as unknown as Db, companyId, actor.userId, "prompt_saved", companyId);
    });
  }

  async function decide(companyId: string, id: string, suggestionId: string, actor: Actor, decision: RetroDecision) {
    await db.transaction(async tx => {
      await lockedRetro(tx, companyId, id);
      const where = and(suggestionScope(companyId, id), eq(retroSuggestions.id, suggestionId));
      const [row] = await tx.select().from(retroSuggestions).where(where);
      if (!row) throw notFound("Suggestion not found.");
      if (row.batchId) throw conflict("This suggestion already belongs to a change batch.");
      if (row.decision === decision) return;
      if (row.decision !== "pending" && decision !== "pending") throw conflict("Undo the previous decision first.");
      await tx.update(retroSuggestions).set({ decision }).where(where);
      await audit(tx as unknown as Db, companyId, actor.userId, "suggestion_decided", id, { suggestionId, decision });
    });
  }

  async function remove(companyId: string, id: string, actor: Actor) {
    await db.transaction(async tx => {
      await lockedRetro(tx, companyId, id);
      const [running] = await tx.select({ id: retroChangeBatches.id }).from(retroChangeBatches)
        .where(and(batchScope(companyId, id), eq(retroChangeBatches.status, "running"))).limit(1);
      if (running) throw conflict("Finish the running change batch before deleting this retro.");
      await tx.delete(retros).where(retroScope(companyId, id));
      await audit(tx as unknown as Db, companyId, actor.userId, "deleted", id);
    });
  }

  async function apply(companyId: string, id: string, actor: Actor, canAssignTasks: boolean) {
    const jobs = await db.transaction(async tx => {
      const retro = await lockedRetro(tx, companyId, id);
      if (retro.status !== "completed") throw conflict("Generate a completed retro before applying changes.");
      const accepted = await tx.select().from(retroSuggestions)
        .where(and(suggestionScope(companyId, id), eq(retroSuggestions.decision, "accepted")));
      if (!accepted.length) throw conflict("Accept a suggestion before applying changes.");
      if (!canAssignTasks && accepted.some(row => row.kind === "skill")) throw unprocessable("Assign tasks permission is required for skill changes.");
      const jobs: Array<{ suggestion: typeof retroSuggestions.$inferSelect; batchId: string }> = [];
      for (const suggestion of accepted) {
        let batchId = suggestion.batchId;
        if (!batchId) {
          const [batch] = await tx.insert(retroChangeBatches).values({
            companyId, retroId: id, title: suggestion.title, diff: suggestion.diff, status: "running",
          }).returning({ id: retroChangeBatches.id });
          batchId = batch!.id;
          await tx.update(retroSuggestions).set({ batchId }).where(and(suggestionScope(companyId, id), eq(retroSuggestions.id, suggestion.id)));
          await audit(tx as unknown as Db, companyId, actor.userId, "batch_started", id, { batchId, suggestionId: suggestion.id });
        }
        jobs.push({ suggestion, batchId });
      }
      return jobs;
    });
    for (const { suggestion, batchId } of jobs) {
      const where = and(batchScope(companyId, id), eq(retroChangeBatches.id, batchId));
      await db.transaction(async tx => {
        const [batch] = await tx.select().from(retroChangeBatches).where(where).for("update");
        if (!batch || batch.status !== "running") return;
        let issueId: string | null = null;
        let error: string | null = null;
        try {
          if (suggestion.kind === "prompt") {
            await instructions.commit({
              companyId, agentId: suggestion.agentId, entryFile: suggestion.targetPath, content: suggestion.replacement,
              baseRevisionId: suggestion.baseHash, source: "board",
            }, actor);
          } else {
            issueId = await tx.transaction(async inner => {
              if (!suggestion.skillId) throw conflict("The skill is unavailable. Generate a new retro.");
              const [skill] = await inner.select({ markdown: companySkills.markdown, currentVersionId: companySkills.currentVersionId })
                .from(companySkills).where(and(skillScope(companyId), eq(companySkills.id, suggestion.skillId))).for("share");
              const hash = skill ? sha256HexOfBytes(Buffer.from(skill.markdown)) : null;
              if (!skill || hash !== suggestion.baseHash || (skill.currentVersionId ?? hash) !== suggestion.baseRef) {
                throw conflict("The skill changed since review. Generate a new retro.");
              }
              const engineering = await inner.select({ id: agents.id }).from(agents)
                .where(and(eq(agents.companyId, companyId), inArray(agents.role, ["engineer", "cto"]), inArray(agents.status, ACTIVE_AGENT_STATES)))
                .orderBy(agents.role, agents.name, agents.id);
              const assigneeAgentId = engineering.find(agent => agent.id === suggestion.agentId)?.id ?? engineering[0]?.id;
              if (!assigneeAgentId) throw unprocessable("Configure an engineering agent before applying skill changes.");
              const fence = "`".repeat((suggestion.diff.match(/`+/g) ?? []).reduce((longest, run) => Math.max(longest, run.length + 1), 3));
              const issue = await tasks.create(companyId, {
                title: `Implement retro change: ${suggestion.title}`,
                description: `Update \`${suggestion.targetPath}\` using the reviewed diff. Verify the current skill version or hash matches \`${suggestion.baseRef}\` before editing.\n\n${fence}diff\n${suggestion.diff}\n${fence}`,
                status: "backlog", priority: "medium", assigneeAgentId, createdByUserId: actor.userId,
                idempotencyKey: `retro-batch:${batchId}`,
              }, inner);
              await logActivity(inner as unknown as Db, {
                companyId, actorType: "user", actorId: actor.userId, action: "issue.created",
                entityType: "issue", entityId: issue.id, details: { retroId: id, batchId },
              });
              return issue.id;
            });
          }
        } catch (failure) {
          error = failure instanceof Error && "status" in failure && Number(failure.status) < 500
            ? failure.message : "Paperclip could not apply this change.";
        }
        await tx.update(retroChangeBatches).set({ issueId, error, status: error ? "failed" : "completed" }).where(where);
        await audit(tx as unknown as Db, companyId, actor.userId, error ? "batch_failed" : "batch_completed", id, { batchId, issueId });
      });
    }
  }

  return { start, list, detail, pendingCount, savePrompt, decide, remove, apply };
}
