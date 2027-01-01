import { and, asc, eq, ne } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { agents, issues, projects, routineTriggers, routines } from "@paperclipai/db";
import {
  formatRoutineTemplateCadence,
  renderRoutineTemplateInstructions,
  routineTemplateScheduleToCron,
  validateRoutineTemplateSchedule,
} from "../vendor/routines-catalog/index.js";
import {
  ROUTINE_ORIGIN_KIND_CATALOG_TEMPLATE,
  acceptRoutineTemplateOfferSchema,
  createRoutineSchema,
  createRoutineTemplateOfferSchema,
  createRoutineTriggerSchema,
  declineRoutineTemplateOfferSchema,
  type AcceptRoutineTemplateOfferInput,
  type CreateRoutineTemplateOfferInput,
  type DeclineRoutineTemplateOfferInput,
  type InstallRoutineTemplateInput,
  type InstallRoutineTemplateResult,
  type RecommendRoutineTemplateInteraction,
  type RecommendRoutineTemplatePayload,
} from "@paperclipai/shared";
import type { Request } from "express";
import { HttpError, conflict, notFound, unprocessable } from "../errors.js";
import { authorizationService } from "./authorization.js";
import { instanceSettingsService } from "./instance-settings.js";
import { issueThreadInteractionService } from "./issue-thread-interactions.js";
import type { PluginWorkerManager } from "./plugin-worker-manager.js";
import { routineTemplatesService } from "./routine-templates.js";
import { routineService, type RoutineVisibilityActor } from "./routines.js";
import { workspacePreferenceService } from "./workspace-preferences.js";

export interface AcceptedRoutineTemplateOffer extends InstallRoutineTemplateResult {
  interaction: RecommendRoutineTemplateInteraction;
  alreadyAccepted: boolean;
}

export interface CreatedRoutineTemplateOffer {
  interaction: RecommendRoutineTemplateInteraction;
  created: boolean;
}

function isValidTimeZone(value: string): boolean {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: value });
    return true;
  } catch {
    return false;
  }
}

export function routineTemplateOfferService(
  db: Db,
  deps: {
    pluginWorkerManager?: PluginWorkerManager;
    routines?: ReturnType<typeof routineService>;
    templates?: ReturnType<typeof routineTemplatesService>;
    interactions?: ReturnType<typeof issueThreadInteractionService>;
  } = {},
) {
  const settings = instanceSettingsService(db);
  const interactions = deps.interactions ?? issueThreadInteractionService(db);
  const templates =
    deps.templates ??
    routineTemplatesService(db, {
      routines: deps.routines ?? routineService(db, { pluginWorkerManager: deps.pluginWorkerManager }),
    });

  async function assertEnabled() {
    const experimental = await settings.getExperimental();
    if (experimental.enableInstallableRoutines !== true) {
      throw notFound("Installable routines are not enabled");
    }
  }

  async function loadIssue(issueId: string, companyId: string) {
    const [row] = await db
      .select({
        id: issues.id,
        companyId: issues.companyId,
        status: issues.status,
        assigneeAgentId: issues.assigneeAgentId,
        projectId: issues.projectId,
        responsibleUserId: issues.responsibleUserId,
      })
      .from(issues)
      .where(and(eq(issues.id, issueId), eq(issues.companyId, companyId)));
    if (!row) throw notFound("Issue not found");
    return row;
  }

  async function resolveTimeZone(requested: string | undefined, userId: string | null | undefined): Promise<string> {
    if (requested !== undefined) {
      const trimmed = requested.trim();
      if (!trimmed || !isValidTimeZone(trimmed)) {
        throw unprocessable(`Invalid timezone: ${requested}`);
      }
      return trimmed;
    }
    if (userId) {
      const pref = await workspacePreferenceService(db).get(userId);
      if (pref.timeZone && isValidTimeZone(pref.timeZone)) {
        return pref.timeZone;
      }
    }
    return "UTC";
  }

  return {
    assertEnabled,

    async createOffer(
      issueRef: { id: string; companyId: string },
      rawInput: CreateRoutineTemplateOfferInput,
      actor: {
        agentId?: string | null;
        userId?: string | null;
        runId?: string | null;
        visibilityActor?: RoutineVisibilityActor;
        requestActor?: Request["actor"];
      },
    ): Promise<CreatedRoutineTemplateOffer> {
      await assertEnabled();
      const data = createRoutineTemplateOfferSchema.parse(rawInput);
      const issue = await loadIssue(issueRef.id, issueRef.companyId);
      if (issue.status === "cancelled") {
        throw conflict("A routine template cannot be recommended on a cancelled task", {
          code: "routine_template_offer_issue_cancelled",
        });
      }

      const viewerUserId = actor.userId ?? issue.responsibleUserId ?? null;
      const visibilityActor: RoutineVisibilityActor =
        actor.visibilityActor !== undefined
          ? actor.visibilityActor
          : actor.agentId
            ? {
                subjectType: "agent",
                subjectId: actor.agentId,
                ...(viewerUserId ? { responsibleUserIds: [viewerUserId] } : {}),
              }
            : viewerUserId
              ? { subjectType: "user", subjectId: viewerUserId }
              : null;
      const detail = await templates.getTemplate(issue.companyId, data.templateRef, {
        viewerUserId,
        visibilityActor,
      });

      const schedule = data.schedule ?? detail.defaultSchedule;
      const scheduleErrors = validateRoutineTemplateSchedule(schedule);
      if (scheduleErrors.length > 0) {
        throw unprocessable(scheduleErrors.join(" "), { code: "invalid_routine_template_schedule" });
      }
      const cadenceLabel = formatRoutineTemplateCadence(schedule);
      const timezone = await resolveTimeZone(data.timezone, viewerUserId);

      const mergedSetupValues: Record<string, string> = {};
      for (const field of detail.setupFields) {
        if (field.default !== undefined && field.default.trim().length > 0) {
          mergedSetupValues[field.key] = field.default.trim();
        }
        if (field.autoFillValue !== undefined && field.autoFillValue.trim().length > 0) {
          mergedSetupValues[field.key] = field.autoFillValue.trim();
        }
      }
      for (const [key, value] of Object.entries(data.setupValues ?? {})) {
        const trimmedKey = key.trim();
        if (!trimmedKey) continue;
        mergedSetupValues[trimmedKey] = value.trim();
      }

      const customized = Boolean(data.customizedInstructions?.trim());
      const instructions = customized
        ? data.customizedInstructions!.trim()
        : renderRoutineTemplateInstructions(detail.instructions, mergedSetupValues, detail.setupFields).rendered;
      const instructionTemplate = customized ? null : detail.instructions;

      const targetAgentId = data.assigneeAgentId !== undefined
        ? data.assigneeAgentId
        : (detail.suggestedAgent?.id ?? issue.assigneeAgentId ?? null);
      const targetProjectId = data.projectId !== undefined
        ? data.projectId
        : (issue.projectId ?? null);

      let canReadTargetProject = true;
      if (targetProjectId) {
        if (actor.requestActor) {
          const decision = await authorizationService(db).decide({
            actor: actor.requestActor,
            action: "project:read",
            resource: {
              type: "project",
              companyId: issue.companyId,
              projectId: targetProjectId,
            },
          });
          canReadTargetProject = decision.allowed;
        } else {
          const routinesSvc = deps.routines ?? routineService(db, { pluginWorkerManager: deps.pluginWorkerManager });
          canReadTargetProject = await routinesSvc.canActorAccessRoutine(
            {
              companyId: issue.companyId,
              visibility: "open",
              ownerTeamId: null,
              projectId: targetProjectId,
              responsibleUserId: null,
              createdByUserId: null,
              assigneeAgentId: null,
              createdByAgentId: null,
            },
            visibilityActor,
          );
        }
        if (!canReadTargetProject && data.projectId !== undefined) {
          throw notFound("Project not found");
        }
      }

      const needAgentLookup = Boolean(targetAgentId && targetAgentId !== detail.suggestedAgent?.id);
      const [agentRows, projectRows] = await Promise.all([
        needAgentLookup
          ? db
              .select({ id: agents.id, name: agents.name })
              .from(agents)
              .where(and(eq(agents.companyId, issue.companyId), eq(agents.id, targetAgentId!)))
              .limit(1)
          : Promise.resolve([]),
        targetProjectId && canReadTargetProject
          ? db
              .select({ id: projects.id, name: projects.name })
              .from(projects)
              .where(and(eq(projects.companyId, issue.companyId), eq(projects.id, targetProjectId)))
              .limit(1)
          : Promise.resolve([]),
      ]);

      let assigneeAgentName: string | null = null;
      if (targetAgentId) {
        if (targetAgentId === detail.suggestedAgent?.id) {
          assigneeAgentName = detail.suggestedAgent.name;
        } else if (agentRows[0]) {
          assigneeAgentName = agentRows[0].name;
        } else if (data.assigneeAgentId !== undefined) {
          throw unprocessable("Assignee agent not found in this company");
        }
      }

      let projectName: string | null = null;
      if (targetProjectId) {
        if (projectRows[0]) {
          projectName = projectRows[0].name;
        } else if (data.projectId !== undefined) {
          throw unprocessable("Project not found in this company");
        }
      }

      const recommendedTitle = data.title ?? detail.name;
      const payload: RecommendRoutineTemplatePayload = {
        version: 1,
        templateKey: detail.key,
        templateSlug: detail.slug,
        templateName: detail.name,
        templateTagline: detail.tagline,
        category: detail.category,
        icon: detail.icon,
        reason: data.reason,
        recommendedTitle,
        instructions,
        instructionTemplate,
        sampleOutput: detail.sampleOutput,
        schedule,
        cadenceLabel,
        timezone,
        assigneeAgentId: targetAgentId,
        assigneeAgentName,
        projectId: targetProjectId,
        projectName,
        requiredConnections: detail.requiredConnections,
        optionalConnections: detail.optionalConnections,
        recommendedSkills: detail.recommendedSkills,
        setupFields: detail.setupFields,
        setupValues: mergedSetupValues,
        customized,
      };

      return interactions.createRoutineTemplateOfferInteraction(issue, {
        payload,
        title: `Install "${recommendedTitle}"?`,
        summary: cadenceLabel,
        createdByAgentId: actor.agentId ?? null,
        createdByUserId: actor.userId ?? null,
        sourceRunId: actor.runId ?? null,
        idempotencyKey: data.idempotencyKey ?? null,
      });
    },

    async acceptOffer(
      issueRef: { id: string; companyId: string },
      interactionId: string,
      rawInput: AcceptRoutineTemplateOfferInput,
      actor: { userId: string; runId?: string | null; visibilityActor?: RoutineVisibilityActor },
    ): Promise<AcceptedRoutineTemplateOffer> {
      await assertEnabled();
      const overrides = acceptRoutineTemplateOfferSchema.parse(rawInput ?? {});
      const issue = await loadIssue(issueRef.id, issueRef.companyId);

      const accepted = await interactions.acceptRoutineTemplateOfferInteraction(
        issue,
        interactionId,
        { userId: actor.userId },
        async (payload, { tx, strandedRoutineId }) => {
          const txRoutines = deps.routines ?? routineService(tx, { pluginWorkerManager: deps.pluginWorkerManager });
          const txTemplates = deps.templates ?? routineTemplatesService(tx, { routines: txRoutines });

          if (strandedRoutineId) {
            const [[existingRoutine], [existingTrigger]] = await Promise.all([
              tx
                .select({
                  id: routines.id,
                  title: routines.title,
                  status: routines.status,
                  originKind: routines.originKind,
                  originId: routines.originId,
                })
                .from(routines)
                .where(and(
                  eq(routines.companyId, issue.companyId),
                  eq(routines.id, strandedRoutineId),
                  ne(routines.status, "archived"),
                ))
                .limit(1),
              tx
                .select({
                  id: routineTriggers.id,
                  label: routineTriggers.label,
                  timezone: routineTriggers.timezone,
                })
                .from(routineTriggers)
                .where(and(
                  eq(routineTriggers.companyId, issue.companyId),
                  eq(routineTriggers.routineId, strandedRoutineId),
                  eq(routineTriggers.kind, "schedule"),
                  eq(routineTriggers.archived, false),
                ))
                .orderBy(asc(routineTriggers.createdAt))
                .limit(1),
            ]);

            if (existingRoutine && existingTrigger) {
              const cadenceLabel = existingTrigger.label?.trim() || payload.cadenceLabel;
              const timezone = existingTrigger.timezone || overrides.timezone || payload.timezone;
              const startPaused = existingRoutine.status === "paused";
              const installed: InstallRoutineTemplateResult = {
                routine: {
                  id: existingRoutine.id,
                  title: existingRoutine.title,
                  status: existingRoutine.status,
                  originKind: existingRoutine.originKind ?? ROUTINE_ORIGIN_KIND_CATALOG_TEMPLATE,
                  originId: existingRoutine.originId ?? payload.templateKey,
                },
                triggerId: existingTrigger.id,
                cadenceLabel,
                timezone,
                startPaused,
              };
              return {
                installed,
                result: {
                  routineId: installed.routine.id,
                  routineTitle: installed.routine.title,
                  cadenceLabel: installed.cadenceLabel,
                  timezone: installed.timezone,
                  startPaused: installed.startPaused,
                },
              };
            }

            if (existingRoutine) {
              await txRoutines.update(
                existingRoutine.id,
                { status: "archived" },
                { userId: actor.userId, runId: actor.runId ?? null },
              );
            }
          }

          const mergedSetupValues: Record<string, string> = {};
          for (const field of payload.setupFields) {
            if (field.default !== undefined && field.default.trim().length > 0) {
              mergedSetupValues[field.key] = field.default.trim();
            }
            if (field.autoFillValue !== undefined && field.autoFillValue.trim().length > 0) {
              mergedSetupValues[field.key] = field.autoFillValue.trim();
            }
          }
          for (const [key, value] of Object.entries(payload.setupValues ?? {})) {
            const trimmedKey = key.trim();
            if (!trimmedKey) continue;
            mergedSetupValues[trimmedKey] = value.trim();
          }
          for (const [key, value] of Object.entries(overrides.setupValues ?? {})) {
            const trimmedKey = key.trim();
            if (!trimmedKey) continue;
            mergedSetupValues[trimmedKey] = value.trim();
          }
          const rawCustomInstructions =
            overrides.instructions ??
            payload.instructionTemplate ??
            payload.instructions;
          let renderedCustomInstructions: string | undefined;
          if (rawCustomInstructions !== undefined) {
            const rendered = renderRoutineTemplateInstructions(
              rawCustomInstructions,
              mergedSetupValues,
              payload.setupFields,
            );
            const requiredKeys = new Set(
              payload.setupFields.filter((field) => field.required).map((field) => field.key),
            );
            const explicitlyClearedRequired = Object.entries(overrides.setupValues ?? {})
              .map(([key, value]) => [key.trim(), value.trim()] as const)
              .filter(([key, value]) => requiredKeys.has(key) && value.length === 0)
              .map(([key]) => key);
            const missingSavedRequired =
              overrides.instructions === undefined && !payload.customized
                ? payload.setupFields
                    .filter((field) => field.required)
                    .filter((field) => {
                      const value = mergedSetupValues[field.key];
                      return typeof value !== "string" || value.trim().length === 0;
                    })
                    .map((field) => field.key)
                : [];
            const missingRequired = Array.from(
              new Set([
                ...rendered.unresolvedKeys.filter((key) => requiredKeys.has(key)),
                ...explicitlyClearedRequired,
                ...missingSavedRequired,
              ]),
            );
            if (missingRequired.length > 0) {
              throw unprocessable(
                `Missing required setup fields: ${missingRequired.join(", ")}`,
                {
                  code: "routine_template_missing_setup_fields",
                  missingFields: missingRequired,
                },
              );
            }
            renderedCustomInstructions = rendered.rendered;
          }
          const installInput: InstallRoutineTemplateInput = {
            title: overrides.title ?? payload.recommendedTitle,
            assigneeAgentId: overrides.assigneeAgentId !== undefined
              ? overrides.assigneeAgentId
              : (payload.assigneeAgentId ?? undefined),
            projectId: overrides.projectId !== undefined
              ? overrides.projectId
              : (payload.projectId ?? null),
            schedule: overrides.schedule ?? payload.schedule,
            timezone: overrides.timezone ?? payload.timezone,
            setupValues: mergedSetupValues,
            instructions: renderedCustomInstructions,
            startPaused: overrides.startPaused ?? false,
          };

          let installed: InstallRoutineTemplateResult;
          try {
            installed = await txTemplates.installTemplate(
              issue.companyId,
              payload.templateKey,
              installInput,
              {
                userId: actor.userId,
                runId: actor.runId ?? null,
              },
            );
          } catch (error) {
            if (
              !(error instanceof HttpError) ||
              error.status !== 404 ||
              error.message !== "Routine template not found"
            ) {
              throw error;
            }
            const fallbackSchedule = installInput.schedule ?? payload.schedule;
            const scheduleErrors = validateRoutineTemplateSchedule(fallbackSchedule);
            if (scheduleErrors.length > 0) {
              throw unprocessable(scheduleErrors.join(" "), { code: "invalid_routine_template_schedule" });
            }
            const fallbackTimezone = await resolveTimeZone(installInput.timezone, actor.userId);
            const fallbackCron = routineTemplateScheduleToCron(fallbackSchedule);
            const fallbackCadenceLabel = formatRoutineTemplateCadence(fallbackSchedule);
            const fallbackInstructions = (renderedCustomInstructions ?? payload.instructions).trim();
            const startPaused = Boolean(installInput.startPaused);
            const routineActor = {
              userId: actor.userId,
              agentId: null,
              runId: actor.runId ?? null,
            };
            let createdRoutine: Awaited<ReturnType<typeof txRoutines.create>> | null = null;
            let createdTrigger: Awaited<ReturnType<typeof txRoutines.createTrigger>>;
            try {
              createdRoutine = await txRoutines.create(
                issue.companyId,
                createRoutineSchema.parse({
                  title: installInput.title ?? payload.recommendedTitle,
                  description: fallbackInstructions,
                  assigneeAgentId: installInput.assigneeAgentId ?? null,
                  projectId: installInput.projectId ?? null,
                  status: startPaused ? "paused" : "active",
                }),
                routineActor,
                {
                  origin: {
                    kind: ROUTINE_ORIGIN_KIND_CATALOG_TEMPLATE,
                    id: payload.templateKey,
                    unique: false,
                  },
                },
              );
              createdTrigger = await txRoutines.createTrigger(
                createdRoutine.id,
                createRoutineTriggerSchema.parse({
                  kind: "schedule",
                  label: fallbackCadenceLabel,
                  cronExpression: fallbackCron,
                  timezone: fallbackTimezone,
                  enabled: true,
                }),
                { ...routineActor, requester: null },
              );
            } catch (fallbackError) {
              if (createdRoutine) {
                await txRoutines
                  .update(createdRoutine.id, { status: "archived" }, routineActor)
                  .catch(() => {});
              }
              throw fallbackError;
            }
            installed = {
              routine: {
                id: createdRoutine.id,
                title: createdRoutine.title,
                status: createdRoutine.status,
                originKind: createdRoutine.originKind ?? ROUTINE_ORIGIN_KIND_CATALOG_TEMPLATE,
                originId: createdRoutine.originId ?? payload.templateKey,
              },
              triggerId: createdTrigger.trigger.id,
              cadenceLabel: fallbackCadenceLabel,
              timezone: fallbackTimezone,
              startPaused: startPaused || createdRoutine.status === "paused",
            };
          }

          return {
            installed,
            result: {
              routineId: installed.routine.id,
              routineTitle: installed.routine.title,
              cadenceLabel: installed.cadenceLabel,
              timezone: installed.timezone,
              startPaused: installed.startPaused,
            },
          };
        },
      );

      if (accepted.alreadyAccepted) {
        const stored = accepted.interaction.result;
        const routineId = stored?.routineId ?? null;
        const acceptVisibilityActor: RoutineVisibilityActor =
          actor.visibilityActor !== undefined
            ? actor.visibilityActor
            : { subjectType: "user", subjectId: actor.userId };
        const routinesSvc = deps.routines ?? routineService(db, { pluginWorkerManager: deps.pluginWorkerManager });
        const [[routineRow], [triggerRow]] = routineId
          ? await Promise.all([
              db
                .select({
                  id: routines.id,
                  companyId: routines.companyId,
                  title: routines.title,
                  status: routines.status,
                  originKind: routines.originKind,
                  originId: routines.originId,
                  visibility: routines.visibility,
                  ownerTeamId: routines.ownerTeamId,
                  projectId: routines.projectId,
                  responsibleUserId: routines.responsibleUserId,
                  createdByUserId: routines.createdByUserId,
                  assigneeAgentId: routines.assigneeAgentId,
                  createdByAgentId: routines.createdByAgentId,
                })
                .from(routines)
                .where(and(eq(routines.companyId, issue.companyId), eq(routines.id, routineId)))
                .limit(1),
              db
                .select({ id: routineTriggers.id })
                .from(routineTriggers)
                .where(and(
                  eq(routineTriggers.companyId, issue.companyId),
                  eq(routineTriggers.routineId, routineId),
                  eq(routineTriggers.kind, "schedule"),
                  eq(routineTriggers.archived, false),
                ))
                .orderBy(asc(routineTriggers.createdAt))
                .limit(1),
            ])
          : [[], []];

        const canReadLiveRoutine = routineRow
          ? await routinesSvc.canActorAccessRoutine(routineRow, acceptVisibilityActor)
          : false;

        return {
          interaction: accepted.interaction,
          routine: routineRow && canReadLiveRoutine
            ? {
                id: routineRow.id,
                title: routineRow.title,
                status: routineRow.status,
                originKind: routineRow.originKind,
                originId: routineRow.originId,
              }
            : {
                id: routineId ?? "",
                title: stored?.routineTitle ?? accepted.interaction.payload.recommendedTitle,
                status: stored?.startPaused ? "paused" : "active",
                originKind: ROUTINE_ORIGIN_KIND_CATALOG_TEMPLATE,
                originId: accepted.interaction.payload.templateKey,
              },
          triggerId: canReadLiveRoutine ? (triggerRow?.id ?? null) : null,
          cadenceLabel: stored?.cadenceLabel ?? accepted.interaction.payload.cadenceLabel,
          timezone: stored?.timezone ?? accepted.interaction.payload.timezone,
          startPaused: stored?.startPaused ?? false,
          alreadyAccepted: true,
        };
      }

      return {
        interaction: accepted.interaction,
        ...accepted.installed!,
        alreadyAccepted: false,
      };
    },

    async declineOffer(
      issueRef: { id: string; companyId: string },
      interactionId: string,
      rawInput: DeclineRoutineTemplateOfferInput,
      actor: { userId: string },
    ): Promise<RecommendRoutineTemplateInteraction> {
      await assertEnabled();
      const data = declineRoutineTemplateOfferSchema.parse(rawInput ?? {});
      const issue = await loadIssue(issueRef.id, issueRef.companyId);
      return interactions.declineRoutineTemplateOfferInteraction(
        issue,
        interactionId,
        data,
        { userId: actor.userId },
      );
    },

    async undoDeclineOffer(
      issueRef: { id: string; companyId: string },
      interactionId: string,
      actor: { userId: string },
    ): Promise<RecommendRoutineTemplateInteraction> {
      await assertEnabled();
      const issue = await loadIssue(issueRef.id, issueRef.companyId);
      return interactions.undoDeclineRoutineTemplateOfferInteraction(
        issue,
        interactionId,
        { userId: actor.userId },
      );
    },
  };
}
