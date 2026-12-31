import type { AgentAppearance } from "../agent-appearance.js";

export const ROUTINE_ORIGIN_KIND_CATALOG_TEMPLATE = "catalog_template" as const;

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

export const ROUTINE_TEMPLATE_HOURLY_INTERVALS = [1, 2, 3, 4, 6, 8, 12, 24] as const;
export type RoutineTemplateHourlyInterval = (typeof ROUTINE_TEMPLATE_HOURLY_INTERVALS)[number];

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
  autoFillValue?: string;
  options?: RoutineTemplateSetupFieldOption[];
}

export interface RoutineTemplateConnectionStatus {
  service: string;
  required: boolean;
  status: "connected" | "missing";
  accountLabel?: string | null;
  connectionId?: string | null;
}

export interface RoutineTemplateInstalledCopy {
  id: string;
  title: string;
  status: string;
}

export interface RoutineTemplateSuggestedAgent {
  id: string;
  name: string;
  title?: string | null;
  icon?: string | null;
  avatarUrl?: string | null;
  appearance?: AgentAppearance | null;
  reason: string;
}

export interface RoutineTemplateDefaultPolicies {
  priority: string;
  concurrencyPolicy: string;
  catchUpPolicy: string;
  activityGatePolicy: string;
}

export interface RoutineTemplateCreator {
  kind: "paperclip" | "agent" | "user";
  id: string;
  name: string;
  avatarUrl?: string | null;
  appearance?: AgentAppearance | null;
  icon?: string | null;
}

export interface RoutineTemplateInstaller {
  kind: "user" | "agent";
  id: string;
  name: string;
  avatarUrl?: string | null;
  appearance?: AgentAppearance | null;
  icon?: string | null;
}

export interface RoutineTemplateSummary {
  key: string;
  slug: string;
  name: string;
  tagline: string;
  category: RoutineTemplateCategory;
  featured?: boolean;
  icon: RoutineTemplateIcon;
  tags: string[];
  recommendedRole?: string | null;
  defaultSchedule: RoutineTemplateSchedule;
  defaultCadenceLabel: string;
  estimatedReadMinutes: number;
  requiredConnections: string[];
  optionalConnections: string[];
  recommendedSkills: string[];
  setupFieldsCount: number;
  alreadyInstalled: boolean;
  installedRoutines: RoutineTemplateInstalledCopy[];
  installedBy?: RoutineTemplateInstaller[];
  creator?: RoutineTemplateCreator;
  connections: RoutineTemplateConnectionStatus[];
  suggestedAgent: RoutineTemplateSuggestedAgent | null;
  hasSampleOutput: boolean;
  contentHash: string;
}

export interface RoutineTemplateDetail extends RoutineTemplateSummary {
  instructions: string;
  rawMarkdown: string;
  sampleOutput: string | null;
  setupFields: RoutineTemplateSetupField[];
  defaultPolicies: RoutineTemplateDefaultPolicies;
}

export interface InstallRoutineTemplateInput {
  title?: string;
  assigneeAgentId?: string | null;
  projectId?: string | null;
  schedule?: RoutineTemplateSchedule;
  timezone?: string;
  setupValues?: Record<string, string>;
  instructions?: string;
  startPaused?: boolean;
}

export interface InstallRoutineTemplateResult {
  routine: {
    id: string;
    title: string;
    status: string;
    originKind: string;
    originId: string | null;
  };
  triggerId: string | null;
  cadenceLabel: string;
  timezone: string;
  startPaused: boolean;
}

export interface RecommendRoutineTemplatePayload {
  version: 1;
  templateKey: string;
  templateSlug: string;
  templateName: string;
  templateTagline: string;
  category: RoutineTemplateCategory;
  icon?: RoutineTemplateIcon;
  reason: string;
  recommendedTitle: string;
  instructions: string;
  instructionTemplate?: string | null;
  sampleOutput?: string | null;
  schedule: RoutineTemplateSchedule;
  cadenceLabel: string;
  timezone: string;
  assigneeAgentId?: string | null;
  assigneeAgentName?: string | null;
  projectId?: string | null;
  projectName?: string | null;
  requiredConnections: string[];
  optionalConnections: string[];
  recommendedSkills: string[];
  setupFields: RoutineTemplateSetupField[];
  setupValues: Record<string, string>;
  customized?: boolean;
}

export const RECOMMEND_ROUTINE_TEMPLATE_DECISIONS = ["accepted", "declined"] as const;
export type RecommendRoutineTemplateDecision = (typeof RECOMMEND_ROUTINE_TEMPLATE_DECISIONS)[number];

export interface RecommendRoutineTemplateResult {
  version: 1;
  outcome?: RecommendRoutineTemplateDecision;
  decision: RecommendRoutineTemplateDecision;
  routineId?: string;
  routineTitle?: string;
  cadenceLabel?: string;
  timezone?: string;
  startPaused?: boolean;
  reason?: string;
}
