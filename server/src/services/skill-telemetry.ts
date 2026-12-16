import {
  trackSkillAgentSynced,
  trackSkillCatalogInstalled,
  trackSkillCatalogViewed,
  trackSkillCreated,
  trackSkillDeleted,
  trackSkillForked,
  trackSkillSearched,
  trackSkillSourceAction,
  trackSkillStudioAction,
  trackSkillUpdated,
  trackSkillUsed,
  type EventDimensionsMap,
  type TelemetryClient,
} from "@paperclipai/shared/telemetry";
import { logger } from "../middleware/logger.js";
import { getTelemetryClient } from "../telemetry.js";
import { withTelemetryCompany } from "../telemetry-company-scope.js";
import { resolveCatalogSkillReference } from "./skills-catalog.js";

const SAFE_CATALOG_SLUG_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const PAPERCLIP_BUNDLED_KEY_PREFIX = "paperclipai/paperclip/";

export type SkillTelemetryActorInput =
  | { actorType?: string | null; agentId?: string | null; userId?: string | null }
  | null
  | undefined;

export type SkillTelemetrySubject = {
  key?: string | null;
  sourceType?: string | null;
  metadata?: Record<string, unknown> | null;
} | null | undefined;

export function resolveSkillActorKind(
  actor: SkillTelemetryActorInput,
): "user" | "agent" | "system" {
  if (!actor) return "system";
  if (actor.actorType === "agent" || actor.agentId) return "agent";
  if (actor.actorType === "user" || actor.userId) return "user";
  return "system";
}

function asSafeCatalogSlug(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return SAFE_CATALOG_SLUG_RE.test(trimmed) ? trimmed : undefined;
}

/**
 * Resolves a telemetry-safe slug ONLY for verified first-party Paperclip skills:
 * 1. Skills installed from `@paperclipai/skills-catalog` (`sourceType === "catalog"`
 *    whose `metadata.catalogId` or `key` resolves in the bundled catalog manifest).
 * 2. Server-protected Paperclip bundled runtime skills (`metadata.sourceKind === "paperclip_bundled"`
 *    under `paperclipai/paperclip/`).
 *
 * Returns `undefined` for all user-authored, forked, local, GitHub, URL, skills.sh,
 * and MCP skills so customer skill names never leave the installation.
 */
export function resolveFirstPartyCatalogSkillSlug(
  skill: SkillTelemetrySubject,
): string | undefined {
  if (!skill) return undefined;
  const metadata = skill.metadata ?? null;
  if (skill.sourceType === "catalog") {
    const ref =
      (typeof metadata?.catalogId === "string" && metadata.catalogId.trim()) ||
      (typeof skill.key === "string" && skill.key.trim()) ||
      null;
    if (!ref) return undefined;
    try {
      const resolved = resolveCatalogSkillReference(ref);
      return asSafeCatalogSlug(resolved.skill?.slug);
    } catch {
      return undefined;
    }
  }
  if (
    metadata?.sourceKind === "paperclip_bundled" &&
    typeof skill.key === "string" &&
    skill.key.startsWith(PAPERCLIP_BUNDLED_KEY_PREFIX)
  ) {
    const remainder = skill.key.slice(PAPERCLIP_BUNDLED_KEY_PREFIX.length);
    if (!remainder.includes("/")) {
      return asSafeCatalogSlug(remainder);
    }
  }
  return undefined;
}

function emitSkillEvent(
  eventName: string,
  companyId: string | null | undefined,
  emit: (client: TelemetryClient) => void,
): void {
  try {
    const client = getTelemetryClient();
    if (!client) return;
    if (companyId) {
      withTelemetryCompany(companyId, () => emit(client));
    } else {
      emit(client);
    }
  } catch (err) {
    logger.warn({ err, event: eventName }, "failed to emit skill telemetry");
  }
}

export function emitSkillCatalogViewed(input: {
  companyId?: string | null;
  actor?: SkillTelemetryActorInput;
  catalogSkill: { slug: string; kind: string; category?: string | null };
  viewKind: EventDimensionsMap["skill.catalog_viewed"]["view_kind"];
}): void {
  const slug = asSafeCatalogSlug(input.catalogSkill.slug);
  if (!slug) return;
  const category = asSafeCatalogSlug(input.catalogSkill.category);
  emitSkillEvent("skill.catalog_viewed", input.companyId, (client) => {
    trackSkillCatalogViewed(client, {
      actorKind: resolveSkillActorKind(input.actor),
      catalogKind: input.catalogSkill.kind,
      catalogSkillSlug: slug,
      viewKind: input.viewKind,
      ...(category ? { catalogCategory: category } : {}),
    });
  });
}

export function emitSkillCatalogInstalled(input: {
  companyId?: string | null;
  actor?: SkillTelemetryActorInput;
  catalogSkill: { slug: string; kind: string; category?: string | null };
  isUpdate: boolean;
}): void {
  const slug = asSafeCatalogSlug(input.catalogSkill.slug);
  if (!slug) return;
  const category = asSafeCatalogSlug(input.catalogSkill.category);
  emitSkillEvent("skill.catalog_installed", input.companyId, (client) => {
    trackSkillCatalogInstalled(client, {
      actorKind: resolveSkillActorKind(input.actor),
      catalogKind: input.catalogSkill.kind,
      catalogSkillSlug: slug,
      isUpdate: input.isUpdate,
      ...(category ? { catalogCategory: category } : {}),
    });
  });
}

export function emitSkillCreated(input: {
  companyId?: string | null;
  actor?: SkillTelemetryActorInput;
  sourceType?: string | null;
  fileCount?: number;
}): void {
  emitSkillEvent("skill.created", input.companyId, (client) => {
    trackSkillCreated(client, {
      actorKind: resolveSkillActorKind(input.actor),
      sourceType: input.sourceType ?? "managed",
      ...(typeof input.fileCount === "number" && input.fileCount >= 0
        ? { fileCount: Math.trunc(input.fileCount) }
        : {}),
    });
  });
}

export function emitSkillUpdated(input: {
  companyId?: string | null;
  actor?: SkillTelemetryActorInput;
  changeKind: EventDimensionsMap["skill.updated"]["change_kind"];
  skill?: SkillTelemetrySubject;
}): void {
  const catalogSkillSlug = resolveFirstPartyCatalogSkillSlug(input.skill);
  emitSkillEvent("skill.updated", input.companyId, (client) => {
    trackSkillUpdated(client, {
      actorKind: resolveSkillActorKind(input.actor),
      changeKind: input.changeKind,
      sourceType: input.skill?.sourceType ?? "unknown",
      ...(catalogSkillSlug ? { catalogSkillSlug } : {}),
    });
  });
}

export function emitSkillForked(input: {
  companyId?: string | null;
  actor?: SkillTelemetryActorInput;
  sourceSkill?: SkillTelemetrySubject;
}): void {
  const catalogSkillSlug = resolveFirstPartyCatalogSkillSlug(input.sourceSkill);
  emitSkillEvent("skill.forked", input.companyId, (client) => {
    trackSkillForked(client, {
      actorKind: resolveSkillActorKind(input.actor),
      sourceType: input.sourceSkill?.sourceType ?? "unknown",
      ...(catalogSkillSlug ? { catalogSkillSlug } : {}),
    });
  });
}

export function emitSkillDeleted(input: {
  companyId?: string | null;
  actor?: SkillTelemetryActorInput;
  skill?: SkillTelemetrySubject;
}): void {
  const catalogSkillSlug = resolveFirstPartyCatalogSkillSlug(input.skill);
  emitSkillEvent("skill.deleted", input.companyId, (client) => {
    trackSkillDeleted(client, {
      actorKind: resolveSkillActorKind(input.actor),
      sourceType: input.skill?.sourceType ?? "unknown",
      ...(catalogSkillSlug ? { catalogSkillSlug } : {}),
    });
  });
}

export function emitSkillSearched(input: {
  companyId?: string | null;
  actor?: SkillTelemetryActorInput;
  surface: EventDimensionsMap["skill.searched"]["surface"];
  hasQuery: boolean;
  hasCategoryFilter: boolean;
  resultCount: number;
}): void {
  emitSkillEvent("skill.searched", input.companyId, (client) => {
    trackSkillSearched(client, {
      actorKind: resolveSkillActorKind(input.actor),
      surface: input.surface,
      hasQuery: input.hasQuery,
      hasCategoryFilter: input.hasCategoryFilter,
      resultCount: Math.max(0, Math.trunc(input.resultCount)),
    });
  });
}

export function emitSkillAgentSynced(input: {
  companyId?: string | null;
  actor?: SkillTelemetryActorInput;
  assignedCount: number;
  addedCount: number;
  removedCount: number;
  pinnedCount: number;
}): void {
  emitSkillEvent("skill.agent_synced", input.companyId, (client) => {
    trackSkillAgentSynced(client, {
      actorKind: resolveSkillActorKind(input.actor),
      assignedCount: Math.max(0, Math.trunc(input.assignedCount)),
      addedCount: Math.max(0, Math.trunc(input.addedCount)),
      removedCount: Math.max(0, Math.trunc(input.removedCount)),
      pinnedCount: Math.max(0, Math.trunc(input.pinnedCount)),
    });
  });
}

export function emitSkillStudioAction(input: {
  companyId?: string | null;
  actor?: SkillTelemetryActorInput;
  action: EventDimensionsMap["skill.studio_action"]["action"];
  skill?: SkillTelemetrySubject;
}): void {
  const catalogSkillSlug = resolveFirstPartyCatalogSkillSlug(input.skill);
  emitSkillEvent("skill.studio_action", input.companyId, (client) => {
    trackSkillStudioAction(client, {
      actorKind: resolveSkillActorKind(input.actor),
      action: input.action,
      ...(input.skill?.sourceType ? { sourceType: input.skill.sourceType } : {}),
      ...(catalogSkillSlug ? { catalogSkillSlug } : {}),
    });
  });
}

export function emitSkillSourceAction(input: {
  companyId?: string | null;
  actor?: SkillTelemetryActorInput;
  action: EventDimensionsMap["skill.source_action"]["action"];
  skillCount?: number;
}): void {
  emitSkillEvent("skill.source_action", input.companyId, (client) => {
    trackSkillSourceAction(client, {
      actorKind: resolveSkillActorKind(input.actor),
      action: input.action,
      ...(typeof input.skillCount === "number" && input.skillCount >= 0
        ? { skillCount: Math.trunc(input.skillCount) }
        : {}),
    });
  });
}

export function emitSkillUsed(input: {
  companyId?: string | null;
  action: EventDimensionsMap["skill.used"]["action"];
  skill?: SkillTelemetrySubject;
  sourceTypeOverride?: EventDimensionsMap["skill.used"]["source_type"];
  skillCount?: number;
}): void {
  const catalogSkillSlug = resolveFirstPartyCatalogSkillSlug(input.skill);
  emitSkillEvent("skill.used", input.companyId, (client) => {
    trackSkillUsed(client, {
      action: input.action,
      sourceType: input.sourceTypeOverride ?? input.skill?.sourceType ?? "unknown",
      ...(catalogSkillSlug ? { catalogSkillSlug } : {}),
      ...(typeof input.skillCount === "number" && input.skillCount >= 0
        ? { skillCount: Math.trunc(input.skillCount) }
        : {}),
    });
  });
}
