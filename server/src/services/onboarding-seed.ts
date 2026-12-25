import { and, eq, ne, sql } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { afterTransactionCommit, agents, companyOnboardingSeeds, goals, toolConnections } from "@paperclipai/db";
import { resolveCloudTrialModel, type ApplyOnboardingSeed } from "@paperclipai/shared";
import { getDefaultCloudTrialInferenceController } from "./cloud-trial-inference.js";
import { trackAgentCreated, trackGoalCreated } from "@paperclipai/shared/telemetry";
import { writePaperclipSkillSyncPreference } from "@paperclipai/adapter-utils/server-utils";
import { findActiveServerAdapter } from "../adapters/registry.js";
import { agentService } from "./agents.js";
import { createAgentLifecycle, scheduleAgentLifecycle } from "./agent-lifecycle.js";
import { withDedicatedDbConnection } from "@paperclipai/db";
import { PAPERCLIP_CORE_SKILL_KEYS } from "./company-skills.js";
import { goalService } from "./goals.js";
import { readBuiltInAgentMarker } from "../lib/built-in-agent-metadata.js";
import { emitServerTelemetryPluginEvent, getTelemetryClient, trackCloudTrialExposure } from "../telemetry.js";
import { resolveTelemetryPerson, withTelemetryActor } from "../telemetry-company-scope.js";
import { logger } from "../middleware/logger.js";
import { logActivity, publishActivity, type ActivityPublication } from "./activity-log.js";

/**
 * Role assigned to the seeded lead agent. The seed's own `agent.role` is
 * customer free text ("Chief of Staff") and lands on `title`; `role` stays the
 * structural `ceo` key the org chart and default-instructions lookup read.
 */
const SEEDED_AGENT_ROLE = "ceo";

/**
 * Adapter the seeded agent is created with. Mirrors the teams-catalog default
 * (`claude_local`), which is the safe adapter for agents created server-side
 * without a human running an environment test first.
 */
const FALLBACK_SEEDED_AGENT_ADAPTER_TYPE = "claude_local";

function seededAgentAdapterType() {
  const configured = process.env.PAPERCLIP_ONBOARDING_SEED_ADAPTER_TYPE?.trim()
    || process.env.PAPERCLIP_TEAMS_CATALOG_DEFAULT_ADAPTER_TYPE?.trim()
    || FALLBACK_SEEDED_AGENT_ADAPTER_TYPE;
  // Server-seeded onboarding deliberately stays on a direct adapter. Native
  // runner rollout is an explicit post-onboarding configuration choice.
  return configured === "paperclip_runner"
    ? FALLBACK_SEEDED_AGENT_ADAPTER_TYPE
    : configured;
}

/**
 * Adapter config for the seeded CEO. The default CEO instructions tell the
 * agent to use the core paperclip skills (hiring, memory, coordination), and
 * an agent's runtime only receives skills listed in its own desired set — so
 * a seeded CEO with an empty adapter config arrives with zero skills and
 * truthfully reports its own toolkit as not installed. Enable the core set
 * whenever the seeded adapter supports skill sync.
 */
function seededAgentAdapterConfig(adapterType: string): Record<string, unknown> {
  const adapter = findActiveServerAdapter(adapterType);
  if (!adapter?.listSkills && !adapter?.syncSkills) return {};
  return writePaperclipSkillSyncPreference(
    {},
    PAPERCLIP_CORE_SKILL_KEYS.map((key) => ({ key, versionId: null })),
  );
}

/**
 * Split a free-text mission into a goal title + description the same way the
 * first-run wizard's `parseOnboardingGoalInput` does: first line is the title,
 * the remainder is the description.
 */
export function parseSeedMission(raw: string): { title: string; description: string | null } {
  const trimmed = raw.trim();
  if (!trimmed) return { title: "", description: null };

  const [firstLine, ...restLines] = trimmed.split(/\r?\n/);
  const description = restLines.join("\n").trim();
  return {
    title: (firstLine ?? "").trim(),
    description: description.length > 0 ? description : null,
  };
}

export type OnboardingSeedApplication = {
  revision: string;
  /** False when the stored revision already matched and nothing was re-applied. */
  changed: boolean;
  goalId: string | null;
  agentId: string | null;
  issueId: string | null;
};

/**
 * The actor fields the audit entry needs, as `getActorInfo` produces them.
 * Narrowed to what {@link LogActivityInput} reads so the route can hand its
 * actor straight through without the service depending on Express.
 */
export type OnboardingSeedAuditActor = {
  actorType: "agent" | "user" | "system" | "plugin";
  actorId: string;
  agentId?: string | null;
  runId?: string | null;
  agentApiKeyId?: string | null;
};

export function onboardingSeedService(db: Db) {
  async function readRecord(dbx: Db, companyId: string) {
    return dbx
      .select()
      .from(companyOnboardingSeeds)
      .where(eq(companyOnboardingSeeds.companyId, companyId))
      .then((rows) => rows[0] ?? null);
  }

  async function goalStillExists(dbx: Db, companyId: string, goalId: string | null) {
    if (!goalId) return false;
    return dbx
      .select({ id: goals.id })
      .from(goals)
      .where(and(eq(goals.id, goalId), eq(goals.companyId, companyId)))
      .then((rows) => rows.length > 0);
  }

  /**
   * The agent a re-push should update rather than duplicate: the one this
   * seed created if it is still around, else a pre-existing lead the tenant
   * already has. Built-in agents are excluded — they are provisioned by the
   * platform and are not the customer's first hire.
   */
  async function resolveTargetAgentId(dbx: Db, companyId: string, recordedAgentId: string | null) {
    if (recordedAgentId) {
      const recorded = await dbx
        .select({ id: agents.id })
        .from(agents)
        .where(and(eq(agents.id, recordedAgentId), eq(agents.companyId, companyId)))
        .then((rows) => rows[0] ?? null);
      if (recorded) return recorded.id;
    }

    const candidates = await dbx
      .select({ id: agents.id, metadata: agents.metadata })
      .from(agents)
      .where(and(
        eq(agents.companyId, companyId),
        eq(agents.role, SEEDED_AGENT_ROLE),
        ne(agents.status, "terminated"),
      ));
    return candidates.find((row) => !readBuiltInAgentMarker(row.metadata))?.id ?? null;
  }

  async function prepareAgent(dbx: Db, companyId: string, seed: ApplyOnboardingSeed, audit?: OnboardingSeedAuditActor) {
    const existing = await readRecord(dbx, companyId);
    if (existing?.revision === seed.revision) return existing.agentId;
    const agentSvc = agentService(dbx);
    const agentName = seed.agent?.name.trim() || null;
    const agentRole = seed.agent?.role?.trim() || null;
    // Agent → the customer's first hire and initial chat partner.
    let agentId = await resolveTargetAgentId(dbx, companyId, existing?.agentId ?? null);
    if (agentName) {
      if (agentId) {
        await agentSvc.update(agentId, { name: agentName, title: agentRole });
      } else {
        const effectiveOnboarding = await getDefaultCloudTrialInferenceController().resolveOnboardingConfig(
          dbx,
          { companyId },
        );
        const actorUserId = audit?.actorType === "user" ? audit.actorId : null;
        trackCloudTrialExposure({
          surface: "onboarding_seed",
          userId: actorUserId,
          companyId,
          enabledOverride: effectiveOnboarding.trialInferenceEnabled,
          onboardingVariantOverride: effectiveOnboarding.onboardingVariant,
        });
        const existingAiConnections = effectiveOnboarding.trialInferenceEnabled
          ? await dbx
              .select({ id: toolConnections.id })
              .from(toolConnections)
              .where(and(eq(toolConnections.companyId, companyId), eq(toolConnections.connectionPurpose, "ai")))
              .limit(1)
          : [];
        const trialModel = resolveCloudTrialModel(
          effectiveOnboarding.trialModel ?? process.env.PAPERCLIP_CLOUD_TRIAL_MODEL,
        );
        const useCloudTrial =
          effectiveOnboarding.trialInferenceEnabled &&
          existingAiConnections.length === 0 &&
          trialModel !== null;
        const adapterType = useCloudTrial ? "paperclip_runner" : seededAgentAdapterType();
        const adapterConfig = useCloudTrial
          ? {
              ...seededAgentAdapterConfig("paperclip_runner"),
              provider: "opencode",
              model: trialModel,
            }
          : seededAgentAdapterConfig(adapterType);
        const created = await createAgentLifecycle(dbx).requestHire(companyId, {
          name: agentName,
          role: SEEDED_AGENT_ROLE,
          title: agentRole,
          adapterType,
          adapterConfig,
          runtimeConfig: useCloudTrial ? { cloudTrialInference: true } : {},
          permissions: {},
          status: "idle",
          spentMonthlyCents: 0,
          lastHeartbeatAt: null,
        }, { createdByUserId: actorUserId });
        agentId = created.id;
        try {
          const telemetryClient = getTelemetryClient();
          if (telemetryClient) {
            const person = resolveTelemetryPerson({ runOwnerUserId: actorUserId });
            withTelemetryActor({ companyId, person }, () =>
              trackAgentCreated(telemetryClient, { agentRole: created.role, agentId: created.id }),
            );
          }
        } catch (err) {
          logger.warn({ err, companyId, agentId: created.id }, "failed to emit agent.created telemetry");
        }
        if (useCloudTrial) {
          void emitServerTelemetryPluginEvent(
            "cloud_trial.started",
            { source: "onboarding_seed", model: trialModel },
            { userId: actorUserId, companyId },
          );
        }
      }
    }

    return agentId;
  }

  async function applyWithin(
    dbx: Db,
    companyId: string,
    seed: ApplyOnboardingSeed,
    preparedAgentId: string | null,
    audit?: OnboardingSeedAuditActor,
  ): Promise<OnboardingSeedApplication> {
    const goalSvc = goalService(dbx);

    const existing = await readRecord(dbx, companyId);
    if (existing && existing.revision === seed.revision) {
      return {
        revision: existing.revision,
        changed: false,
        goalId: existing.goalId,
        agentId: existing.agentId,
        issueId: existing.issueId,
      };
    }

    const mission = seed.mission?.trim() || null;
    const agentName = seed.agent?.name.trim() || null;
    const agentRole = seed.agent?.role?.trim() || null;
    const firstTaskTitle = seed.firstTask?.title.trim() || null;
    const firstTaskDetails = seed.firstTask?.details?.trim() || null;

    // 1. Mission → the company-level goal the dashboard reads.
    let goalId = existing?.goalId ?? null;
    if (mission) {
      const parsed = parseSeedMission(mission);
      const target = (await goalStillExists(dbx, companyId, goalId))
        ? goalId
        : (await goalSvc.getDefaultCompanyGoal(companyId))?.id ?? null;
      if (target) {
        await goalSvc.update(target, {
          title: parsed.title,
          description: parsed.description,
        });
        goalId = target;
      } else {
        const created = await goalSvc.create(companyId, {
          title: parsed.title,
          description: parsed.description,
          level: "company",
          status: "active",
        });
        goalId = created.id;
        const goalActorUserId = audit?.actorType === "user" ? audit.actorId : null;
        const goalPerson = resolveTelemetryPerson({ runOwnerUserId: goalActorUserId });
        afterTransactionCommit(() => {
          try {
            const telemetryClient = getTelemetryClient();
            if (telemetryClient) {
              withTelemetryActor({ companyId, person: goalPerson }, () =>
                trackGoalCreated(telemetryClient, { goalLevel: created.level }),
              );
            }
          } catch (err) {
            logger.warn({ err, companyId, goalId: created.id }, "failed to emit goal.created telemetry");
          }
        });
      }
    }

    const agentId = preparedAgentId;

    // Signup ideas are context for the first chat, never authorization to
    // create execution work. Preserve old back-references without modifying
    // historical tasks when Cloud pushes an updated seed.
    const issueId = existing?.issueId ?? null;

    // 4. Record the revision last. Everything above has to have landed before
    //    this row claims the seed is applied.
    const now = new Date();
    const values = {
      companyId,
      revision: seed.revision,
      mission,
      agentName,
      agentRole,
      firstTaskTitle,
      firstTaskDetails,
      goalId,
      agentId,
      issueId,
      appliedAt: now,
      updatedAt: now,
    };
    await dbx
      .insert(companyOnboardingSeeds)
      .values(values)
      .onConflictDoUpdate({
        target: companyOnboardingSeeds.companyId,
        set: {
          revision: values.revision,
          mission: values.mission,
          agentName: values.agentName,
          agentRole: values.agentRole,
          firstTaskTitle: values.firstTaskTitle,
          firstTaskDetails: values.firstTaskDetails,
          goalId: values.goalId,
          agentId: values.agentId,
          issueId: values.issueId,
          appliedAt: values.appliedAt,
          updatedAt: values.updatedAt,
        },
      });

    return { revision: seed.revision, changed: true, goalId, agentId, issueId };
  }

  // Hire first. If the content transaction fails, a retry reuses the committed agent.
  // The dedicated transaction holds only the workflow lock, not the hire writes.
  async function apply(
    companyId: string,
    seed: ApplyOnboardingSeed,
    audit?: OnboardingSeedAuditActor,
  ): Promise<OnboardingSeedApplication> {
    // Collected inside the transaction, published only after it commits: the
    // activity row is transactional but its realtime/plugin fan-out is not, and
    // announcing a seed that then rolled back would be worse than announcing it
    // late.
    const publications: ActivityPublication[] = [];

    const database = db;
    const lockKey = `paperclip:onboarding-seed:${companyId}`;
    return withDedicatedDbConnection(db, lockDb => lockDb.transaction(async lock => {
      await lock.execute(sql`select pg_advisory_xact_lock(hashtextextended(${lockKey}, 0))`);
      const preparedAgentId = await prepareAgent(database, companyId, seed, audit);
      const result = await database.transaction(async (tx) => {
        const dbx = tx as unknown as Db;
        const applied = await applyWithin(dbx, companyId, seed, preparedAgentId, audit);

        if (applied.changed && audit) {
          await logActivity(
            dbx,
            {
              companyId,
              actorType: audit.actorType,
              actorId: audit.actorId,
              agentId: audit.agentId,
              runId: audit.runId,
              agentApiKeyId: audit.agentApiKeyId,
              action: "company.onboarding_seed_applied",
              entityType: "company",
              entityId: companyId,
              details: {
                revision: applied.revision,
                goalId: applied.goalId,
                agentId: applied.agentId,
                issueId: applied.issueId,
              },
            },
            publications,
          );
        }

        return applied;
      });

      for (const publication of publications) publishActivity(publication);
      if (result.agentId) scheduleAgentLifecycle(db, result.agentId);
      return result;
    }));
  }

  return { apply, get: (companyId: string) => readRecord(db, companyId) };
}
