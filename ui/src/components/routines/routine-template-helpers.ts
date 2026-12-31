import type {
  AgentAppearance,
  RoutineTemplateCategory,
  RoutineTemplateConnectionStatus,
  RoutineTemplateCreator,
  RoutineTemplateDetail,
  RoutineTemplateSchedule,
  RoutineTemplateSetupField,
  RoutineTemplateSummary,
} from "@paperclipai/shared";

export interface RoutineTemplateAgentOption {
  id: string;
  name: string;
  role?: string | null;
  title?: string | null;
  icon?: string | null;
  avatarUrl?: string | null;
  appearance?: AgentAppearance | null;
}

export interface RoutineTemplateProjectOption {
  id: string;
  name: string;
  color?: string | null;
}

export const DEFAULT_PAPERCLIP_CREATOR: RoutineTemplateCreator = {
  kind: "paperclip",
  id: "paperclip",
  name: "Paperclip",
  avatarUrl: null,
  icon: null,
};

export function resolveTemplateCreator(
  template: Pick<RoutineTemplateSummary, "creator">,
): RoutineTemplateCreator {
  return template.creator ?? DEFAULT_PAPERCLIP_CREATOR;
}

export interface RoutineTemplateSchedulePreset {
  id: string;
  label: string;
  schedule: RoutineTemplateSchedule;
}

export const ROUTINE_TEMPLATE_CATEGORY_OPTIONS: ReadonlyArray<{
  id: RoutineTemplateCategory;
  label: string;
}> = [
  { id: "management", label: "Management" },
  { id: "coding", label: "Coding" },
  { id: "chief-of-staff", label: "Chief of Staff" },
  { id: "engineering", label: "Engineering" },
  { id: "quality-ops", label: "Quality & Ops" },
  { id: "support", label: "Support" },
  { id: "community", label: "Community" },
];

export function formatCategoryLabel(category: RoutineTemplateCategory | string): string {
  return (
    ROUTINE_TEMPLATE_CATEGORY_OPTIONS.find((item) => item.id === category)?.label ??
    category
  );
}

export interface RoutineTemplateCategorySection<T> {
  id: string;
  label: string;
  templates: T[];
}

/**
 * Organizes directory templates into a "Most Used" featured shelf and ordered category shelves.
 * Featured templates appear in both "Most Used" and their own category section.
 */
export function groupRoutineTemplatesBySection<
  T extends Pick<RoutineTemplateSummary, "category" | "featured">,
>(templates: readonly T[]): {
  mostUsed: T[];
  categories: RoutineTemplateCategorySection<T>[];
} {
  const mostUsed: T[] = [];
  const byCategory = new Map<string, T[]>();

  for (const template of templates) {
    if (template.featured) {
      mostUsed.push(template);
    }
    const list = byCategory.get(template.category) ?? [];
    list.push(template);
    byCategory.set(template.category, list);
  }

  const categories: RoutineTemplateCategorySection<T>[] = [];
  const seen = new Set<string>();

  for (const option of ROUTINE_TEMPLATE_CATEGORY_OPTIONS) {
    const items = byCategory.get(option.id);
    if (!items || items.length === 0) continue;
    seen.add(option.id);
    categories.push({ id: option.id, label: option.label, templates: items });
  }

  for (const [categoryId, items] of byCategory.entries()) {
    if (seen.has(categoryId) || items.length === 0) continue;
    categories.push({
      id: categoryId,
      label: formatCategoryLabel(categoryId),
      templates: items,
    });
  }

  return { mostUsed, categories };
}

const KNOWN_SERVICE_LABELS: Record<string, string> = {
  github: "GitHub",
  slack: "Slack",
  sentry: "Sentry",
  discord: "Discord",
  plain: "Plain",
  linear: "Linear",
  notion: "Notion",
  gmail: "Gmail",
  google: "Google",
  jira: "Jira",
  pagerduty: "PagerDuty",
};

export function formatServiceLabel(service: string): string {
  const normalized = service.trim().toLowerCase();
  if (!normalized) return service;
  if (KNOWN_SERVICE_LABELS[normalized]) return KNOWN_SERVICE_LABELS[normalized]!;
  return normalized
    .split(/[-_\s]+/)
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(" ");
}

export const ROUTINE_TEMPLATE_SCHEDULE_PRESETS: ReadonlyArray<RoutineTemplateSchedulePreset> = [
  {
    id: "hourly",
    label: "Every hour",
    schedule: { frequency: "hourly", minute: 0 },
  },
  {
    id: "every-6h",
    label: "Every 6 hours",
    schedule: { frequency: "hourly", intervalHours: 6, minute: 0 },
  },
  {
    id: "daily-600",
    label: "Every day at 6:00 AM",
    schedule: { frequency: "daily", hour: 6, minute: 0 },
  },
  {
    id: "daily-630",
    label: "Every day at 6:30 AM",
    schedule: { frequency: "daily", hour: 6, minute: 30 },
  },
  {
    id: "weekdays-730",
    label: "Weekdays at 7:30 AM",
    schedule: { frequency: "weekdays", hour: 7, minute: 30 },
  },
  {
    id: "weekdays-900",
    label: "Weekdays at 9:00 AM",
    schedule: { frequency: "weekdays", hour: 9, minute: 0 },
  },
  {
    id: "weekly-mon-900",
    label: "Every Monday at 9:00 AM",
    schedule: { frequency: "weekly", dayOfWeek: "monday", hour: 9, minute: 0 },
  },
];

function schedulesEqual(a: RoutineTemplateSchedule, b: RoutineTemplateSchedule): boolean {
  return (
    a.frequency === b.frequency &&
    (a.hour ?? null) === (b.hour ?? null) &&
    (a.minute ?? 0) === (b.minute ?? 0) &&
    (a.intervalHours ?? 1) === (b.intervalHours ?? 1) &&
    (a.dayOfWeek ?? null) === (b.dayOfWeek ?? null) &&
    (a.dayOfMonth ?? null) === (b.dayOfMonth ?? null)
  );
}

export const CUSTOM_SCHEDULE_PRESET_ID = "__template_default__";

export function buildSchedulePresetsForTemplate(
  defaultSchedule: RoutineTemplateSchedule,
  defaultLabel: string,
): {
  presets: RoutineTemplateSchedulePreset[];
  defaultPresetId: string;
} {
  const matched = ROUTINE_TEMPLATE_SCHEDULE_PRESETS.find((preset) =>
    schedulesEqual(preset.schedule, defaultSchedule),
  );
  if (matched) {
    return {
      presets: [...ROUTINE_TEMPLATE_SCHEDULE_PRESETS],
      defaultPresetId: matched.id,
    };
  }
  return {
    presets: [
      {
        id: CUSTOM_SCHEDULE_PRESET_ID,
        label: defaultLabel,
        schedule: defaultSchedule,
      },
      ...ROUTINE_TEMPLATE_SCHEDULE_PRESETS,
    ],
    defaultPresetId: CUSTOM_SCHEDULE_PRESET_ID,
  };
}

export function localTimeZone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  } catch {
    return "UTC";
  }
}

export function formatTimezoneShort(timezone: string): string {
  const parts = timezone.split("/");
  return parts.length > 1 ? parts[parts.length - 1]!.replaceAll("_", " ") : timezone;
}

export function formatReadMinutes(minutes: number | undefined | null): string {
  const value = minutes && Number.isFinite(minutes) && minutes > 0 ? Math.round(minutes) : 1;
  return `${value} min read`;
}

export function estimateReadMinutesFromMarkdown(markdown: string): number {
  const words = markdown.trim().split(/\s+/).filter(Boolean).length;
  return Math.max(1, Math.round(words / 220));
}

export function renderTemplateInstructions(
  markdown: string,
  setupValues: Record<string, string>,
  setupFields?: readonly RoutineTemplateSetupField[],
): string {
  const fieldByKey = new Map(
    (setupFields ?? []).map((field) => [field.key, field] as const),
  );

  return markdown.replace(/\{\{\s*([a-zA-Z0-9_.-]+)\s*\}\}/g, (_match, rawKey: string) => {
    const direct = setupValues[rawKey]?.trim();
    if (direct) return direct;

    if (rawKey.endsWith("_label")) {
      const baseKey = rawKey.slice(0, -"_label".length);
      const field = fieldByKey.get(baseKey);
      const value =
        setupValues[baseKey]?.trim() ||
        field?.autoFillValue?.trim() ||
        field?.default?.trim() ||
        "";
      if (value && field?.options) {
        const option = field.options.find((opt) => opt.value === value);
        if (option) return option.label;
      }
      if (value) return value;
    }

    const field = fieldByKey.get(rawKey);
    const fallback = field?.autoFillValue?.trim() || field?.default?.trim();
    if (fallback) return fallback;

    return `{{${rawKey}}}`;
  });
}

export function buildInitialSetupValues(
  setupFields: readonly RoutineTemplateSetupField[],
  prefilled?: Record<string, string> | null,
): Record<string, string> {
  const values: Record<string, string> = {};
  for (const field of setupFields) {
    values[field.key] =
      prefilled?.[field.key] ??
      field.autoFillValue ??
      field.default ??
      "";
  }
  return values;
}

export function isRoutineTemplateDetail(
  template: RoutineTemplateSummary | RoutineTemplateDetail,
): template is RoutineTemplateDetail {
  return "instructions" in template && typeof template.instructions === "string";
}

export function resolveRequiredConnections(
  connections: readonly RoutineTemplateConnectionStatus[],
  overrideConnectedServices?: Record<string, boolean>,
): RoutineTemplateConnectionStatus[] {
  return connections
    .filter((conn) => conn.required)
    .map((conn) =>
      overrideConnectedServices?.[conn.service]
        ? { ...conn, status: "connected" as const, accountLabel: conn.accountLabel ?? "Connected" }
        : conn,
    );
}

export function buildAppsConnectHref(service: string): string {
  const q = service.trim();
  return q ? `/apps?q=${encodeURIComponent(q)}` : "/apps";
}
