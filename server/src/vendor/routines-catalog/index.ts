/**
 * Development shim for the bundled routines catalog.
 *
 * Source-mode server entry points do not build workspace dependencies first,
 * so this shim loads the package source through the TypeScript runtime. The
 * server build replaces the emitted shim with the package's compiled `dist`
 * tree and Markdown catalog so published `@paperclipai/server` packages have
 * no workspace runtime dependency on `@paperclipai/routines-catalog`.
 * Keep server imports pointed at this relative boundary.
 */
type RoutinesCatalogModule = typeof import("@paperclipai/routines-catalog");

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
} from "@paperclipai/routines-catalog";

const sourceUrl = new URL(
  "../../../../packages/routines-catalog/src/index.ts",
  import.meta.url,
);
const catalog = (await import(sourceUrl.href)) as RoutinesCatalogModule;

export const catalogManifest = catalog.catalogManifest;
export const catalogRoutineTemplates = catalog.catalogRoutineTemplates;
export const extractRoutineTemplatePlaceholders = catalog.extractRoutineTemplatePlaceholders;
export const findBundledRoutineTemplate = catalog.findBundledRoutineTemplate;
export const formatRoutineTemplateCadence = catalog.formatRoutineTemplateCadence;
export const getBundledRoutineCatalog = catalog.getBundledRoutineCatalog;
export const listBundledRoutineTemplates = catalog.listBundledRoutineTemplates;
export const readBundledRoutineTemplateContent = catalog.readBundledRoutineTemplateContent;
export const renderRoutineTemplateInstructions = catalog.renderRoutineTemplateInstructions;
export const routineTemplateScheduleToCron = catalog.routineTemplateScheduleToCron;
export const validateRoutineTemplateSchedule = catalog.validateRoutineTemplateSchedule;
