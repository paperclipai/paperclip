import { createHash } from "node:crypto";
import { and, asc, desc, eq, or } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { companyRoutineTemplates } from "@paperclipai/db";
import {
  readBundledRoutineTemplateContent,
  type RoutineCatalogTemplateEntry,
} from "../vendor/routines-catalog/index.js";
import {
  agentAvatarUrl,
  type AgentAppearance,
  type CreateRoutineTemplateInput,
  type RoutineTemplateCategory,
  type RoutineTemplateCreator,
  type RoutineTemplateDefaultPolicies,
  type RoutineTemplateIcon,
  type RoutineTemplateInstaller,
  type RoutineTemplateSchedule,
  type RoutineTemplateSetupField,
} from "@paperclipai/shared";
import { conflict } from "../errors.js";

export const PAPERCLIP_CREATOR: RoutineTemplateCreator = {
  kind: "paperclip",
  id: "paperclip",
  name: "Paperclip",
  avatarUrl: null,
  appearance: null,
  icon: null,
};

export interface CompanyTemplateAgentRecord {
  id: string;
  name: string;
  role: string;
  title: string | null;
  icon: string | null;
  appearance: AgentAppearance | null;
  status: string;
}

export interface CompanyTemplateUserRecord {
  id: string;
  name: string;
  image: string | null;
}

export interface RoutineTemplateSummarySource {
  key: string;
  slug: string;
  name: string;
  tagline: string;
  category: RoutineTemplateCategory;
  featured: boolean;
  icon: RoutineTemplateIcon;
  tags: string[];
  recommendedRole: string | null;
  defaultSchedule: RoutineTemplateSchedule;
  defaultCadenceLabel: string;
  estimatedReadMinutes: number;
  requiredConnections: string[];
  optionalConnections: string[];
  recommendedSkills: string[];
  setupFieldsCount: number;
  hasSampleOutput: boolean;
  contentHash: string;
}

export interface ResolvedTemplateSource {
  entry: RoutineTemplateSummarySource;
  instructions: string;
  rawMarkdown: string;
  sampleOutput: string | null;
  setupFields: RoutineTemplateSetupField[];
  defaultPolicies: RoutineTemplateDefaultPolicies;
  creator: RoutineTemplateCreator;
}

export interface RawRoutineInstallRow {
  originId: string;
  createdByUserId: string | null;
  createdByAgentId: string | null;
  responsibleUserId: string | null;
}

export type CompanyTemplateRow = typeof companyRoutineTemplates.$inferSelect;

export interface CompanyTemplateSummaryRow {
  id: string;
  key: string;
  slug: string;
  name: string;
  tagline: string;
  category: string;
  icon: string;
  tags: string[];
  recommendedRole: string | null;
  defaultSchedule: RoutineTemplateSchedule;
  defaultCadenceLabel: string;
  estimatedReadMinutes: number;
  setupFieldsCount: number;
  requiredConnections: string[];
  optionalConnections: string[];
  recommendedSkills: string[];
  contentHash: string;
  createdByAgentId: string | null;
  createdByUserId: string | null;
}

export function slugifyTemplateName(name: string): string {
  const slug = name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 80);
  return slug || "routine-template";
}

export function estimateReadMinutes(markdown: string): number {
  const words = markdown.trim().split(/\s+/).filter(Boolean).length;
  return Math.max(1, Math.round(words / 220));
}

export function isUniqueViolationError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const candidate = error as { code?: unknown; cause?: { code?: unknown } };
  return candidate.code === "23505" || candidate.cause?.code === "23505";
}

export function bundledEntryToSummarySource(
  entry: RoutineCatalogTemplateEntry,
): RoutineTemplateSummarySource {
  return {
    key: entry.key,
    slug: entry.slug,
    name: entry.name,
    tagline: entry.tagline,
    category: entry.category,
    featured: Boolean(entry.featured),
    icon: entry.icon,
    tags: entry.tags,
    recommendedRole: entry.recommendedRole,
    defaultSchedule: entry.defaultSchedule,
    defaultCadenceLabel: entry.defaultCadenceLabel,
    estimatedReadMinutes: entry.estimatedReadMinutes,
    requiredConnections: entry.requiredConnections,
    optionalConnections: entry.optionalConnections,
    recommendedSkills: entry.recommendedSkills,
    setupFieldsCount: entry.setupFields.length,
    hasSampleOutput: entry.hasSampleOutput,
    contentHash: entry.contentHash,
  };
}

export function resolveCreatorFromRow(
  row: Pick<CompanyTemplateRow, "createdByAgentId" | "createdByUserId">,
  context: {
    agentById: ReadonlyMap<string, CompanyTemplateAgentRecord>;
    userById: ReadonlyMap<string, CompanyTemplateUserRecord>;
  },
): RoutineTemplateCreator {
  if (row.createdByAgentId) {
    const agent = context.agentById.get(row.createdByAgentId);
    if (agent) {
      return {
        kind: "agent",
        id: agent.id,
        name: agent.name,
        avatarUrl: agent.appearance ? agentAvatarUrl(agent.appearance) : null,
        appearance: agent.appearance ?? null,
        icon: agent.icon,
      };
    }
  }
  if (row.createdByUserId) {
    const user = context.userById.get(row.createdByUserId);
    if (user) {
      return {
        kind: "user",
        id: user.id,
        name: user.name,
        avatarUrl: user.image ?? null,
        appearance: null,
        icon: null,
      };
    }
    return {
      kind: "user",
      id: row.createdByUserId,
      name:
        row.createdByUserId === "local-board" || row.createdByUserId === "board"
          ? "Board"
          : row.createdByUserId,
      avatarUrl: null,
      appearance: null,
      icon: null,
    };
  }
  return PAPERCLIP_CREATOR;
}

export function buildInstallersByOriginId(
  rawInstallRows: readonly RawRoutineInstallRow[],
  agentById: ReadonlyMap<string, CompanyTemplateAgentRecord>,
  userById: ReadonlyMap<string, CompanyTemplateUserRecord>,
): Map<string, RoutineTemplateInstaller[]> {
  const installersByOriginId = new Map<string, RoutineTemplateInstaller[]>();
  for (const row of rawInstallRows) {
    let installer: RoutineTemplateInstaller | null = null;
    const userCandidate =
      row.createdByUserId && row.createdByUserId !== "board" && row.createdByUserId !== "local-board"
        ? row.createdByUserId
        : row.responsibleUserId &&
            row.responsibleUserId !== "board" &&
            row.responsibleUserId !== "local-board"
          ? row.responsibleUserId
          : null;
    if (userCandidate) {
      const user = userById.get(userCandidate);
      installer = {
        kind: "user",
        id: userCandidate,
        name: user?.name ?? userCandidate,
        avatarUrl: user?.image ?? null,
        appearance: null,
        icon: null,
      };
    } else if (row.createdByAgentId) {
      const agent = agentById.get(row.createdByAgentId);
      if (agent) {
        installer = {
          kind: "agent",
          id: agent.id,
          name: agent.name,
          avatarUrl: agent.appearance ? agentAvatarUrl(agent.appearance) : null,
          appearance: agent.appearance ?? null,
          icon: agent.icon,
        };
      }
    } else if (row.createdByUserId) {
      installer = {
        kind: "user",
        id: row.createdByUserId,
        name:
          row.createdByUserId === "local-board" || row.createdByUserId === "board"
            ? "Board"
            : row.createdByUserId,
        avatarUrl: null,
        appearance: null,
        icon: null,
      };
    }
    if (!installer) continue;
    const list = installersByOriginId.get(row.originId) ?? [];
    if (!list.some((existing) => existing.kind === installer.kind && existing.id === installer.id)) {
      list.push(installer);
      installersByOriginId.set(row.originId, list);
    }
  }
  return installersByOriginId;
}

export function companyTemplateSummaryRowToSource(
  row: CompanyTemplateSummaryRow,
  context: {
    agentById: ReadonlyMap<string, CompanyTemplateAgentRecord>;
    userById: ReadonlyMap<string, CompanyTemplateUserRecord>;
  },
): { entry: RoutineTemplateSummarySource; creator: RoutineTemplateCreator } {
  return {
    entry: {
      key: row.key,
      slug: row.slug,
      name: row.name,
      tagline: row.tagline,
      category: row.category as RoutineTemplateCategory,
      featured: false,
      icon: row.icon as RoutineTemplateIcon,
      tags: row.tags ?? [],
      recommendedRole: row.recommendedRole ?? null,
      defaultSchedule: row.defaultSchedule,
      defaultCadenceLabel: row.defaultCadenceLabel,
      estimatedReadMinutes: row.estimatedReadMinutes,
      requiredConnections: row.requiredConnections ?? [],
      optionalConnections: row.optionalConnections ?? [],
      recommendedSkills: row.recommendedSkills ?? [],
      setupFieldsCount: row.setupFieldsCount,
      hasSampleOutput: false,
      contentHash: row.contentHash,
    },
    creator: resolveCreatorFromRow(row, context),
  };
}

export function companyTemplateRowToResolvedSource(
  row: CompanyTemplateRow,
  context: {
    agentById: ReadonlyMap<string, CompanyTemplateAgentRecord>;
    userById: ReadonlyMap<string, CompanyTemplateUserRecord>;
  },
): ResolvedTemplateSource {
  const setupFields = row.setupFields ?? [];
  const summarySource = companyTemplateSummaryRowToSource(
    {
      ...row,
      estimatedReadMinutes: row.estimatedReadMinutes || estimateReadMinutes(row.instructions),
      setupFieldsCount: setupFields.length,
    },
    context,
  );
  return {
    entry: summarySource.entry,
    instructions: row.instructions,
    rawMarkdown: row.instructions,
    sampleOutput: null,
    setupFields,
    defaultPolicies: row.defaultPolicies,
    creator: summarySource.creator,
  };
}

export async function listCompanyRoutineTemplateSummaries(
  db: Db,
  companyId: string,
): Promise<CompanyTemplateSummaryRow[]> {
  return db
    .select({
      id: companyRoutineTemplates.id,
      key: companyRoutineTemplates.key,
      slug: companyRoutineTemplates.slug,
      name: companyRoutineTemplates.name,
      tagline: companyRoutineTemplates.tagline,
      category: companyRoutineTemplates.category,
      icon: companyRoutineTemplates.icon,
      tags: companyRoutineTemplates.tags,
      recommendedRole: companyRoutineTemplates.recommendedRole,
      defaultSchedule: companyRoutineTemplates.defaultSchedule,
      defaultCadenceLabel: companyRoutineTemplates.defaultCadenceLabel,
      estimatedReadMinutes: companyRoutineTemplates.estimatedReadMinutes,
      setupFieldsCount: companyRoutineTemplates.setupFieldsCount,
      requiredConnections: companyRoutineTemplates.requiredConnections,
      optionalConnections: companyRoutineTemplates.optionalConnections,
      recommendedSkills: companyRoutineTemplates.recommendedSkills,
      contentHash: companyRoutineTemplates.contentHash,
      createdByAgentId: companyRoutineTemplates.createdByAgentId,
      createdByUserId: companyRoutineTemplates.createdByUserId,
    })
    .from(companyRoutineTemplates)
    .where(eq(companyRoutineTemplates.companyId, companyId))
    .orderBy(desc(companyRoutineTemplates.createdAt), asc(companyRoutineTemplates.id));
}

export async function findCompanyRoutineTemplateByRef(
  db: Db,
  companyId: string,
  ref: string,
): Promise<CompanyTemplateRow | null> {
  const [custom] = await db
    .select()
    .from(companyRoutineTemplates)
    .where(
      and(
        eq(companyRoutineTemplates.companyId, companyId),
        or(eq(companyRoutineTemplates.slug, ref), eq(companyRoutineTemplates.key, ref)),
      ),
    )
    .limit(1);
  return custom ?? null;
}

const MAX_AUTO_SLUG_INSERT_ATTEMPTS = 20;

export async function insertCompanyRoutineTemplate(
  db: Db,
  companyId: string,
  input: CreateRoutineTemplateInput,
  defaultCadenceLabel: string,
  actor: { agentId?: string | null; userId?: string | null },
): Promise<CompanyTemplateRow> {
  const baseSlug = input.slug ?? slugifyTemplateName(input.name);
  const existingRows = await db
    .select({ slug: companyRoutineTemplates.slug })
    .from(companyRoutineTemplates)
    .where(eq(companyRoutineTemplates.companyId, companyId));
  const takenSlugs = new Set(existingRows.map((row) => row.slug));

  const isTaken = (candidate: string) =>
    takenSlugs.has(candidate) || Boolean(readBundledRoutineTemplateContent(candidate));

  let slug = baseSlug;
  let suffix = 2;
  if (isTaken(slug)) {
    if (input.slug) {
      throw conflict(`Routine template slug "${slug}" already exists`, {
        code: "routine_template_slug_exists",
      });
    }
    while (isTaken(`${baseSlug}-${suffix}`)) {
      suffix += 1;
    }
    slug = `${baseSlug}-${suffix}`;
    suffix += 1;
  }

  const defaultPolicies: RoutineTemplateDefaultPolicies = {
    priority: "medium",
    concurrencyPolicy: "coalesce_if_active",
    catchUpPolicy: "skip_missed",
    activityGatePolicy: "always",
  };
  const estimatedReadMinutes = estimateReadMinutes(input.instructions);
  const setupFieldsCount = input.setupFields.length;
  const contentHash = createHash("sha256")
    .update(
      JSON.stringify({
        name: input.name,
        tagline: input.tagline,
        instructions: input.instructions,
        defaultSchedule: input.defaultSchedule,
      }),
    )
    .digest("hex");

  for (let attempt = 0; attempt < MAX_AUTO_SLUG_INSERT_ATTEMPTS; attempt += 1) {
    const key = `company/${slug}`;
    try {
      const [inserted] = await db
        .insert(companyRoutineTemplates)
        .values({
          companyId,
          key,
          slug,
          name: input.name,
          tagline: input.tagline,
          category: input.category,
          icon: input.icon,
          tags: input.tags,
          recommendedRole: input.recommendedRole ?? null,
          defaultSchedule: input.defaultSchedule,
          defaultCadenceLabel,
          estimatedReadMinutes,
          setupFieldsCount,
          instructions: input.instructions,
          requiredConnections: input.requiredConnections,
          optionalConnections: input.optionalConnections,
          recommendedSkills: input.recommendedSkills,
          setupFields: input.setupFields,
          defaultPolicies,
          contentHash,
          createdByAgentId: actor.agentId ?? null,
          createdByUserId: actor.userId ?? null,
        })
        .returning();
      return inserted!;
    } catch (error) {
      if (!isUniqueViolationError(error)) {
        throw error;
      }
      if (input.slug) {
        throw conflict(`Routine template slug "${slug}" already exists`, {
          code: "routine_template_slug_exists",
        });
      }
      takenSlugs.add(slug);
      while (isTaken(`${baseSlug}-${suffix}`)) {
        suffix += 1;
      }
      slug = `${baseSlug}-${suffix}`;
      suffix += 1;
    }
  }

  throw conflict(`Could not allocate a unique slug for routine template "${input.name}"`, {
    code: "routine_template_slug_exists",
  });
}
