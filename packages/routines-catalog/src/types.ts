export const ROUTINE_TEMPLATE_CATEGORIES = [
  "management",
  "coding",
  "chief-of-staff",
  "engineering",
  "quality-ops",
  "support",
  "community",
] as const;

export type RoutineTemplateCategory = (typeof ROUTINE_TEMPLATE_CATEGORIES)[number];

export const ROUTINE_TEMPLATE_ICONS = [
  "sunrise",
  "git-pull-request",
  "flask-conical",
  "bug",
  "message-square",
  "life-buoy",
  "file-text",
  "repeat",
] as const;

export type RoutineTemplateIcon = (typeof ROUTINE_TEMPLATE_ICONS)[number];

export const ROUTINE_TEMPLATE_FREQUENCIES = [
  "hourly",
  "daily",
  "weekdays",
  "weekly",
  "monthly",
] as const;

export type RoutineTemplateFrequency = (typeof ROUTINE_TEMPLATE_FREQUENCIES)[number];

export const ROUTINE_TEMPLATE_DAYS_OF_WEEK = [
  "sunday",
  "monday",
  "tuesday",
  "wednesday",
  "thursday",
  "friday",
  "saturday",
] as const;

export type RoutineTemplateDayOfWeek = (typeof ROUTINE_TEMPLATE_DAYS_OF_WEEK)[number];

export const ROUTINE_TEMPLATE_PRIORITIES = [
  "critical",
  "high",
  "medium",
  "low",
] as const;

export type RoutineTemplatePriority = (typeof ROUTINE_TEMPLATE_PRIORITIES)[number];

export const ROUTINE_TEMPLATE_CONCURRENCY_POLICIES = [
  "coalesce_if_active",
  "always_enqueue",
  "skip_if_active",
] as const;

export type RoutineTemplateConcurrencyPolicy =
  (typeof ROUTINE_TEMPLATE_CONCURRENCY_POLICIES)[number];

export const ROUTINE_TEMPLATE_CATCH_UP_POLICIES = [
  "skip_missed",
  "enqueue_missed_with_cap",
] as const;

export type RoutineTemplateCatchUpPolicy =
  (typeof ROUTINE_TEMPLATE_CATCH_UP_POLICIES)[number];

export const ROUTINE_TEMPLATE_ACTIVITY_GATE_POLICIES = [
  "always",
  "require_external_activity",
] as const;

export type RoutineTemplateActivityGatePolicy =
  (typeof ROUTINE_TEMPLATE_ACTIVITY_GATE_POLICIES)[number];

export interface RoutineTemplateSchedule {
  frequency: RoutineTemplateFrequency;
  hour?: number;
  minute?: number;
  intervalHours?: number;
  dayOfWeek?: RoutineTemplateDayOfWeek;
  dayOfMonth?: number;
}

export interface RoutineTemplateSetupFieldOption {
  value: string;
  label: string;
}

export interface RoutineTemplateSetupField {
  key: string;
  label: string;
  type?: "text" | "select";
  placeholder?: string;
  hint?: string;
  autoFillFrom?: string;
  required?: boolean;
  default?: string;
  options?: RoutineTemplateSetupFieldOption[];
}

export interface RoutineTemplateDefaultPolicies {
  priority: RoutineTemplatePriority;
  concurrencyPolicy: RoutineTemplateConcurrencyPolicy;
  catchUpPolicy: RoutineTemplateCatchUpPolicy;
  activityGatePolicy: RoutineTemplateActivityGatePolicy;
}

export type RoutineCatalogKind = "bundled";

export type RoutineCatalogFileKind = "routine" | "sample-output" | "markdown" | "other";

export interface RoutineCatalogFile {
  path: string;
  kind: RoutineCatalogFileKind;
  sizeBytes: number;
  sha256: string;
}

export interface RoutineCatalogTemplateEntry {
  id: string;
  key: string;
  kind: RoutineCatalogKind;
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
  defaultCronExpression: string;
  defaultPolicies: RoutineTemplateDefaultPolicies;
  requiredConnections: string[];
  optionalConnections: string[];
  recommendedSkills: string[];
  setupFields: RoutineTemplateSetupField[];
  estimatedReadMinutes: number;
  path: string;
  entrypoint: "ROUTINE.md";
  sampleOutputPath: string | null;
  hasSampleOutput: boolean;
  files: RoutineCatalogFile[];
  contentHash: string;
}

export interface RoutineCatalogManifest {
  schemaVersion: 1;
  packageName: "@paperclipai/routines-catalog";
  packageVersion: string;
  generatedAt: string;
  templates: RoutineCatalogTemplateEntry[];
}

export interface RoutineTemplateContent {
  entry: RoutineCatalogTemplateEntry;
  instructions: string;
  sampleOutput: string | null;
  rawMarkdown: string;
}

export interface RenderedRoutineInstructions {
  rendered: string;
  unresolvedKeys: string[];
}

export interface RoutineCatalogValidationResult {
  valid: boolean;
  errors: string[];
  manifest: RoutineCatalogManifest;
}
