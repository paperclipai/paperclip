import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import catalogManifestJson from "../generated/catalog.json" with { type: "json" };
import { parseFrontmatterMarkdown } from "./frontmatter.js";
import type {
  RoutineCatalogManifest,
  RoutineCatalogTemplateEntry,
  RoutineTemplateContent,
} from "./types.js";

export {
  ROUTINE_TEMPLATE_ACTIVITY_GATE_POLICIES,
  ROUTINE_TEMPLATE_CATCH_UP_POLICIES,
  ROUTINE_TEMPLATE_CATEGORIES,
  ROUTINE_TEMPLATE_CONCURRENCY_POLICIES,
  ROUTINE_TEMPLATE_DAYS_OF_WEEK,
  ROUTINE_TEMPLATE_FREQUENCIES,
  ROUTINE_TEMPLATE_ICONS,
  ROUTINE_TEMPLATE_PRIORITIES,
} from "./types.js";

export type {
  RenderedRoutineInstructions,
  RoutineCatalogFile,
  RoutineCatalogFileKind,
  RoutineCatalogKind,
  RoutineCatalogManifest,
  RoutineCatalogTemplateEntry,
  RoutineCatalogValidationResult,
  RoutineTemplateActivityGatePolicy,
  RoutineTemplateCatchUpPolicy,
  RoutineTemplateCategory,
  RoutineTemplateConcurrencyPolicy,
  RoutineTemplateContent,
  RoutineTemplateDayOfWeek,
  RoutineTemplateDefaultPolicies,
  RoutineTemplateFrequency,
  RoutineTemplateIcon,
  RoutineTemplatePriority,
  RoutineTemplateSchedule,
  RoutineTemplateSetupField,
  RoutineTemplateSetupFieldOption,
} from "./types.js";

export {
  extractRoutineTemplatePlaceholders,
  renderRoutineTemplateInstructions,
} from "./render.js";

export {
  formatRoutineTemplateCadence,
  routineTemplateScheduleToCron,
  validateRoutineTemplateSchedule,
} from "./schedule.js";

export const catalogManifest = catalogManifestJson as RoutineCatalogManifest;

export const catalogRoutineTemplates: RoutineCatalogTemplateEntry[] = catalogManifest.templates;

const templatesByKeyLower = new Map<string, RoutineCatalogTemplateEntry>();
const templatesByIdLower = new Map<string, RoutineCatalogTemplateEntry>();
const templatesBySlugLower = new Map<string, RoutineCatalogTemplateEntry>();

for (const template of catalogRoutineTemplates) {
  templatesByKeyLower.set(template.key.toLowerCase(), template);
  templatesByIdLower.set(template.id.toLowerCase(), template);
  templatesBySlugLower.set(template.slug.toLowerCase(), template);
}

const contentCache = new Map<string, RoutineTemplateContent>();

function resolvePackageRoot(): string {
  const currentDir = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [path.resolve(currentDir, ".."), path.resolve(currentDir, "../..")];
  for (const candidate of candidates) {
    if (existsSync(path.join(candidate, "catalog"))) {
      return candidate;
    }
  }
  return candidates[0]!;
}

const PACKAGE_ROOT = resolvePackageRoot();

export function getBundledRoutineCatalog(): RoutineCatalogManifest {
  return catalogManifest;
}

export function listBundledRoutineTemplates(): RoutineCatalogTemplateEntry[] {
  return [...catalogManifest.templates];
}

export function findBundledRoutineTemplate(ref: string): RoutineCatalogTemplateEntry | null {
  const normalized = ref.trim().toLowerCase();
  if (normalized.length === 0) return null;

  return (
    templatesByKeyLower.get(normalized)
    ?? templatesByIdLower.get(normalized)
    ?? templatesBySlugLower.get(normalized)
    ?? null
  );
}

export function readBundledRoutineTemplateContent(ref: string): RoutineTemplateContent | null {
  const entry = findBundledRoutineTemplate(ref);
  if (!entry) return null;

  const cached = contentCache.get(entry.key);
  if (cached) return cached;

  const templateDir = path.resolve(PACKAGE_ROOT, entry.path);
  const rawMarkdown = readFileSync(path.join(templateDir, entry.entrypoint), "utf8");
  const parsed = parseFrontmatterMarkdown(rawMarkdown);
  const sampleOutput = entry.sampleOutputPath
    ? readFileSync(path.join(templateDir, entry.sampleOutputPath), "utf8").trim()
    : null;

  const content: RoutineTemplateContent = {
    entry,
    instructions: parsed.body,
    sampleOutput,
    rawMarkdown,
  };
  contentCache.set(entry.key, content);
  return content;
}
