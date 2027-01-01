import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import {
  asBoolean,
  asInteger,
  asString,
  asStringArray,
  isPlainRecord,
  parseFrontmatterMarkdown,
} from "./frontmatter.js";
import { extractRoutineTemplatePlaceholders } from "./render.js";
import {
  formatRoutineTemplateCadence,
  routineTemplateScheduleToCron,
  validateRoutineTemplateSchedule,
} from "./schedule.js";
import {
  ROUTINE_TEMPLATE_ACTIVITY_GATE_POLICIES,
  ROUTINE_TEMPLATE_CATCH_UP_POLICIES,
  ROUTINE_TEMPLATE_CATEGORIES,
  ROUTINE_TEMPLATE_CONCURRENCY_POLICIES,
  ROUTINE_TEMPLATE_DAYS_OF_WEEK,
  ROUTINE_TEMPLATE_FREQUENCIES,
  ROUTINE_TEMPLATE_ICONS,
  ROUTINE_TEMPLATE_PRIORITIES,
  type RoutineCatalogFile,
  type RoutineCatalogFileKind,
  type RoutineCatalogKind,
  type RoutineCatalogManifest,
  type RoutineCatalogTemplateEntry,
  type RoutineTemplateActivityGatePolicy,
  type RoutineTemplateCatchUpPolicy,
  type RoutineTemplateCategory,
  type RoutineTemplateConcurrencyPolicy,
  type RoutineTemplateDayOfWeek,
  type RoutineTemplateDefaultPolicies,
  type RoutineTemplateFrequency,
  type RoutineTemplateIcon,
  type RoutineTemplatePriority,
  type RoutineTemplateSchedule,
  type RoutineTemplateSetupField,
  type RoutineTemplateSetupFieldOption,
} from "./types.js";

const CATALOG_PACKAGE_NAME = "@paperclipai/routines-catalog";
const CATALOG_SCHEMA_VERSION = 1;
const ROUTINE_ENTRYPOINT = "ROUTINE.md";
const SAMPLE_OUTPUT_FILENAME = "sample-output.md";
const MAX_CATALOG_FILE_BYTES = 1024 * 1024;
const SLUG_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const SETUP_FIELD_KEY_PATTERN = /^[a-z][a-z0-9_]*$/;
const CONNECTION_SLUG_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

const CATEGORY_SET = new Set<string>(ROUTINE_TEMPLATE_CATEGORIES);
const ICON_SET = new Set<string>(ROUTINE_TEMPLATE_ICONS);
const FREQUENCY_SET = new Set<string>(ROUTINE_TEMPLATE_FREQUENCIES);
const DAY_OF_WEEK_SET = new Set<string>(ROUTINE_TEMPLATE_DAYS_OF_WEEK);
const PRIORITY_SET = new Set<string>(ROUTINE_TEMPLATE_PRIORITIES);
const CONCURRENCY_SET = new Set<string>(ROUTINE_TEMPLATE_CONCURRENCY_POLICIES);
const CATCH_UP_SET = new Set<string>(ROUTINE_TEMPLATE_CATCH_UP_POLICIES);
const ACTIVITY_GATE_SET = new Set<string>(ROUTINE_TEMPLATE_ACTIVITY_GATE_POLICIES);

const DEFAULT_POLICIES: RoutineTemplateDefaultPolicies = {
  priority: "medium",
  concurrencyPolicy: "coalesce_if_active",
  catchUpPolicy: "skip_missed",
  activityGatePolicy: "always",
};

interface RoutineCandidate {
  kind: RoutineCatalogKind;
  slug: string;
  absolutePath: string;
}

interface BuildCatalogManifestOptions {
  packageDir: string;
  generatedAt?: string;
}

export interface BuildCatalogManifestResult {
  manifest: RoutineCatalogManifest;
  errors: string[];
}

export function formatCatalogManifest(manifest: RoutineCatalogManifest): string {
  return `${JSON.stringify(manifest, null, 2)}\n`;
}

export async function buildExpectedCatalogManifest(
  packageDir: string,
): Promise<BuildCatalogManifestResult> {
  const existing = await readExistingManifest(packageDir);
  const firstPass = await buildCatalogManifest({
    packageDir,
    generatedAt: existing?.generatedAt ?? new Date().toISOString(),
  });

  if (existing && sameManifestExceptGeneratedAt(existing, firstPass.manifest)) {
    return firstPass;
  }

  return buildCatalogManifest({
    packageDir,
    generatedAt: new Date().toISOString(),
  });
}

export async function buildCatalogManifest(
  options: BuildCatalogManifestOptions,
): Promise<BuildCatalogManifestResult> {
  const packageDir = path.resolve(options.packageDir);
  const packageJson = await readPackageJson(packageDir);
  const errors: string[] = [];
  const candidates = await discoverRoutineCandidates(packageDir, errors);
  const built: Array<{ entry: RoutineCatalogTemplateEntry; order: number }> = [];

  for (const candidate of candidates) {
    const result = await buildCatalogTemplate(packageDir, candidate, errors);
    if (result) built.push(result);
  }

  built.sort((a, b) => a.order - b.order || a.entry.slug.localeCompare(b.entry.slug));
  const templates = built.map((item) => item.entry);
  collectUniquenessErrors(templates, errors);

  return {
    manifest: {
      schemaVersion: CATALOG_SCHEMA_VERSION,
      packageName: CATALOG_PACKAGE_NAME,
      packageVersion: packageJson.version,
      generatedAt: options.generatedAt ?? new Date().toISOString(),
      templates,
    },
    errors,
  };
}

export async function validateCatalog(packageDir: string): Promise<BuildCatalogManifestResult> {
  const expected = await buildExpectedCatalogManifest(packageDir);
  const generatedPath = path.join(packageDir, "generated", "catalog.json");
  const errors = [...expected.errors];

  let generatedText: string | null = null;
  try {
    generatedText = await fs.readFile(generatedPath, "utf8");
    JSON.parse(generatedText);
  } catch (error) {
    errors.push(`generated/catalog.json is missing or invalid: ${errorMessage(error)}`);
  }

  if (generatedText !== null) {
    const expectedText = formatCatalogManifest(expected.manifest);
    if (generatedText !== expectedText) {
      errors.push(
        "generated/catalog.json is stale. Run pnpm --filter @paperclipai/routines-catalog build.",
      );
    }
  }

  return {
    manifest: expected.manifest,
    errors,
  };
}

export async function writeCatalogManifest(packageDir: string) {
  const result = await buildExpectedCatalogManifest(packageDir);
  if (result.errors.length > 0) return result;

  const generatedDir = path.join(packageDir, "generated");
  await fs.mkdir(generatedDir, { recursive: true });
  await fs.writeFile(
    path.join(generatedDir, "catalog.json"),
    formatCatalogManifest(result.manifest),
    "utf8",
  );
  return result;
}

async function readPackageJson(packageDir: string) {
  const packageJsonPath = path.join(packageDir, "package.json");
  const packageJson = JSON.parse(await fs.readFile(packageJsonPath, "utf8")) as { version?: unknown };
  const version = asString(packageJson.version);
  if (!version) throw new Error(`${packageJsonPath} must declare a package version.`);
  return { version };
}

async function readExistingManifest(packageDir: string): Promise<RoutineCatalogManifest | null> {
  try {
    return JSON.parse(
      await fs.readFile(path.join(packageDir, "generated", "catalog.json"), "utf8"),
    ) as RoutineCatalogManifest;
  } catch {
    return null;
  }
}

async function discoverRoutineCandidates(packageDir: string, errors: string[]) {
  const catalogDir = path.join(packageDir, "catalog");
  const candidates: RoutineCandidate[] = [];

  if (!existsSync(catalogDir)) {
    errors.push("catalog directory is missing.");
    return candidates;
  }

  await collectMisplacedRoutineFiles(catalogDir, errors);

  const bundledDir = path.join(catalogDir, "bundled");
  if (!existsSync(bundledDir)) {
    errors.push("catalog/bundled directory is missing.");
    return candidates;
  }

  for (const slugEntry of await sortedDirEntries(bundledDir)) {
    if (!slugEntry.isDirectory()) continue;
    const slug = slugEntry.name;
    const templateDir = path.join(bundledDir, slug);
    if (!existsSync(path.join(templateDir, ROUTINE_ENTRYPOINT))) {
      errors.push(`${relativePackagePath(packageDir, templateDir)} is missing ${ROUTINE_ENTRYPOINT}.`);
      continue;
    }
    candidates.push({ kind: "bundled", slug, absolutePath: templateDir });
  }

  return candidates;
}

async function collectMisplacedRoutineFiles(catalogDir: string, errors: string[]) {
  async function visit(dir: string) {
    for (const entry of await sortedDirEntries(dir)) {
      const absolutePath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        await visit(absolutePath);
        continue;
      }
      if (entry.name !== ROUTINE_ENTRYPOINT) continue;

      const relativePath = toPosixPath(path.relative(catalogDir, absolutePath));
      const parts = relativePath.split("/");
      if (parts.length !== 3 || parts[0] !== "bundled") {
        errors.push(`catalog/${relativePath} is not under catalog/bundled/<slug>/${ROUTINE_ENTRYPOINT}.`);
      }
    }
  }

  await visit(catalogDir);
}

async function buildCatalogTemplate(
  packageDir: string,
  candidate: RoutineCandidate,
  errors: string[],
): Promise<{ entry: RoutineCatalogTemplateEntry; order: number } | null> {
  const prefix = relativePackagePath(packageDir, candidate.absolutePath);
  if (!SLUG_PATTERN.test(candidate.slug)) {
    errors.push(`${prefix} has invalid slug "${candidate.slug}"; use lowercase URL slugs.`);
  }

  const id = `paperclipai:routines:${candidate.slug}`;
  const key = `paperclipai/routines/${candidate.slug}`;
  const entrypointPath = path.join(candidate.absolutePath, ROUTINE_ENTRYPOINT);
  const rawMarkdown = await fs.readFile(entrypointPath, "utf8");
  const parsed = parseFrontmatterMarkdown(rawMarkdown);
  const fm = parsed.frontmatter;

  if (!parsed.hasFrontmatter) {
    errors.push(`${prefix}/${ROUTINE_ENTRYPOINT} must start with YAML frontmatter.`);
  }

  const name = asString(fm.name);
  if (!name) errors.push(`${prefix}/${ROUTINE_ENTRYPOINT} frontmatter must include name.`);

  const tagline = asString(fm.tagline);
  if (!tagline) errors.push(`${prefix}/${ROUTINE_ENTRYPOINT} frontmatter must include tagline.`);

  const explicitKey = asString(fm.key);
  if (explicitKey && explicitKey !== key) {
    errors.push(`${prefix}/${ROUTINE_ENTRYPOINT} key must be ${key} (got ${explicitKey}).`);
  }

  const explicitSlug = asString(fm.slug);
  if (explicitSlug && explicitSlug !== candidate.slug) {
    errors.push(`${prefix}/${ROUTINE_ENTRYPOINT} slug must be ${candidate.slug} (got ${explicitSlug}).`);
  }

  const categoryRaw = asString(fm.category);
  const category = categoryRaw && CATEGORY_SET.has(categoryRaw)
    ? (categoryRaw as RoutineTemplateCategory)
    : null;
  if (!category) {
    errors.push(
      `${prefix}/${ROUTINE_ENTRYPOINT} category must be one of ${ROUTINE_TEMPLATE_CATEGORIES.join(", ")} (got ${String(fm.category)}).`,
    );
  }

  const iconRaw = asString(fm.icon);
  const icon = iconRaw && ICON_SET.has(iconRaw) ? (iconRaw as RoutineTemplateIcon) : null;
  if (!icon) {
    errors.push(
      `${prefix}/${ROUTINE_ENTRYPOINT} icon must be one of ${ROUTINE_TEMPLATE_ICONS.join(", ")} (got ${String(fm.icon)}).`,
    );
  }

  let featured = false;
  if (fm.featured !== undefined) {
    const parsedFeatured = asBoolean(fm.featured);
    if (parsedFeatured === null) {
      errors.push(`${prefix}/${ROUTINE_ENTRYPOINT} featured must be a boolean.`);
    } else {
      featured = parsedFeatured;
    }
  }

  const orderRaw = fm.order;
  let order = 100;
  if (orderRaw !== undefined) {
    const parsedOrder = asInteger(orderRaw);
    if (parsedOrder === null || parsedOrder < 0) {
      errors.push(`${prefix}/${ROUTINE_ENTRYPOINT} order must be a non-negative integer.`);
    } else {
      order = parsedOrder;
    }
  }

  const tags = readStringArrayField(fm.tags, "tags", prefix, errors);
  const recommendedRole = fm.recommendedRole === undefined || fm.recommendedRole === null
    ? null
    : asString(fm.recommendedRole);
  if (fm.recommendedRole !== undefined && fm.recommendedRole !== null && !recommendedRole) {
    errors.push(`${prefix}/${ROUTINE_ENTRYPOINT} recommendedRole must be a non-empty string or null.`);
  }

  const requiredConnections = readConnectionArrayField(
    fm.requiredConnections,
    "requiredConnections",
    prefix,
    errors,
  );
  const optionalConnections = readConnectionArrayField(
    fm.optionalConnections,
    "optionalConnections",
    prefix,
    errors,
  );
  const recommendedSkills = readStringArrayField(
    fm.recommendedSkills,
    "recommendedSkills",
    prefix,
    errors,
  );

  const defaultSchedule = parseScheduleField(fm.defaultSchedule, prefix, errors);
  const defaultPolicies = parsePoliciesField(fm.defaultPolicies, prefix, errors);
  const setupFields = parseSetupFields(fm.setupFields, prefix, errors);

  const instructions = parsed.body.trim();
  if (instructions.length === 0) {
    errors.push(`${prefix}/${ROUTINE_ENTRYPOINT} must include non-empty Markdown instructions.`);
  }

  validateInstructionPlaceholders(instructions, setupFields, prefix, errors);

  const files = await collectTemplateFiles(packageDir, candidate.absolutePath, prefix, errors);
  const hasSampleOutput = files.some((file) => file.path === SAMPLE_OUTPUT_FILENAME);
  if (hasSampleOutput) {
    const sampleText = (
      await fs.readFile(path.join(candidate.absolutePath, SAMPLE_OUTPUT_FILENAME), "utf8")
    ).trim();
    if (sampleText.length === 0) {
      errors.push(`${prefix}/${SAMPLE_OUTPUT_FILENAME} must not be empty.`);
    }
  }

  if (!name || !tagline || !category || !icon || !defaultSchedule) {
    return null;
  }

  const defaultCadenceLabel = formatRoutineTemplateCadence(defaultSchedule);
  const defaultCronExpression = routineTemplateScheduleToCron(defaultSchedule);
  const estimatedReadMinutes = estimateReadMinutes(instructions);

  return {
    order,
    entry: {
      id,
      key,
      kind: candidate.kind,
      slug: candidate.slug,
      name,
      tagline,
      category,
      featured,
      icon,
      tags,
      recommendedRole,
      defaultSchedule,
      defaultCadenceLabel,
      defaultCronExpression,
      defaultPolicies,
      requiredConnections,
      optionalConnections,
      recommendedSkills,
      setupFields,
      estimatedReadMinutes,
      path: toPosixPath(path.relative(packageDir, candidate.absolutePath)),
      entrypoint: ROUTINE_ENTRYPOINT,
      sampleOutputPath: hasSampleOutput ? SAMPLE_OUTPUT_FILENAME : null,
      hasSampleOutput,
      files,
      contentHash: buildContentHash(files),
    },
  };
}

function parseScheduleField(
  raw: unknown,
  prefix: string,
  errors: string[],
): RoutineTemplateSchedule | null {
  if (!isPlainRecord(raw)) {
    errors.push(`${prefix}/${ROUTINE_ENTRYPOINT} frontmatter must include defaultSchedule object.`);
    return null;
  }

  const frequencyRaw = asString(raw.frequency);
  if (!frequencyRaw || !FREQUENCY_SET.has(frequencyRaw)) {
    errors.push(
      `${prefix}/${ROUTINE_ENTRYPOINT} defaultSchedule.frequency must be one of ${ROUTINE_TEMPLATE_FREQUENCIES.join(", ")}.`,
    );
    return null;
  }

  const schedule: RoutineTemplateSchedule = {
    frequency: frequencyRaw as RoutineTemplateFrequency,
  };

  if (raw.hour !== undefined) {
    const hour = asInteger(raw.hour);
    if (hour === null) {
      errors.push(`${prefix}/${ROUTINE_ENTRYPOINT} defaultSchedule.hour must be an integer.`);
    } else {
      schedule.hour = hour;
    }
  }

  if (raw.minute !== undefined) {
    const minute = asInteger(raw.minute);
    if (minute === null) {
      errors.push(`${prefix}/${ROUTINE_ENTRYPOINT} defaultSchedule.minute must be an integer.`);
    } else {
      schedule.minute = minute;
    }
  } else {
    schedule.minute = 0;
  }

  if (raw.intervalHours !== undefined) {
    const intervalHours = asInteger(raw.intervalHours);
    if (intervalHours === null) {
      errors.push(`${prefix}/${ROUTINE_ENTRYPOINT} defaultSchedule.intervalHours must be an integer.`);
    } else {
      schedule.intervalHours = intervalHours;
    }
  }

  if (raw.dayOfWeek !== undefined) {
    const dayOfWeek = asString(raw.dayOfWeek)?.toLowerCase() ?? null;
    if (!dayOfWeek || !DAY_OF_WEEK_SET.has(dayOfWeek)) {
      errors.push(
        `${prefix}/${ROUTINE_ENTRYPOINT} defaultSchedule.dayOfWeek must be one of ${ROUTINE_TEMPLATE_DAYS_OF_WEEK.join(", ")}.`,
      );
    } else {
      schedule.dayOfWeek = dayOfWeek as RoutineTemplateDayOfWeek;
    }
  }

  if (raw.dayOfMonth !== undefined) {
    const dayOfMonth = asInteger(raw.dayOfMonth);
    if (dayOfMonth === null) {
      errors.push(`${prefix}/${ROUTINE_ENTRYPOINT} defaultSchedule.dayOfMonth must be an integer.`);
    } else {
      schedule.dayOfMonth = dayOfMonth;
    }
  }

  const scheduleErrors = validateRoutineTemplateSchedule(schedule);
  for (const err of scheduleErrors) {
    errors.push(`${prefix}/${ROUTINE_ENTRYPOINT} ${err}`);
  }
  return scheduleErrors.length === 0 ? schedule : null;
}

function parsePoliciesField(
  raw: unknown,
  prefix: string,
  errors: string[],
): RoutineTemplateDefaultPolicies {
  if (raw === undefined) {
    return { ...DEFAULT_POLICIES };
  }
  if (!isPlainRecord(raw)) {
    errors.push(`${prefix}/${ROUTINE_ENTRYPOINT} defaultPolicies must be an object.`);
    return { ...DEFAULT_POLICIES };
  }

  const policies: RoutineTemplateDefaultPolicies = { ...DEFAULT_POLICIES };

  if (raw.priority !== undefined) {
    const priority = asString(raw.priority);
    if (!priority || !PRIORITY_SET.has(priority)) {
      errors.push(
        `${prefix}/${ROUTINE_ENTRYPOINT} defaultPolicies.priority must be one of ${ROUTINE_TEMPLATE_PRIORITIES.join(", ")}.`,
      );
    } else {
      policies.priority = priority as RoutineTemplatePriority;
    }
  }

  if (raw.concurrencyPolicy !== undefined) {
    const concurrencyPolicy = asString(raw.concurrencyPolicy);
    if (!concurrencyPolicy || !CONCURRENCY_SET.has(concurrencyPolicy)) {
      errors.push(
        `${prefix}/${ROUTINE_ENTRYPOINT} defaultPolicies.concurrencyPolicy must be one of ${ROUTINE_TEMPLATE_CONCURRENCY_POLICIES.join(", ")}.`,
      );
    } else {
      policies.concurrencyPolicy = concurrencyPolicy as RoutineTemplateConcurrencyPolicy;
    }
  }

  if (raw.catchUpPolicy !== undefined) {
    const catchUpPolicy = asString(raw.catchUpPolicy);
    if (!catchUpPolicy || !CATCH_UP_SET.has(catchUpPolicy)) {
      errors.push(
        `${prefix}/${ROUTINE_ENTRYPOINT} defaultPolicies.catchUpPolicy must be one of ${ROUTINE_TEMPLATE_CATCH_UP_POLICIES.join(", ")}.`,
      );
    } else {
      policies.catchUpPolicy = catchUpPolicy as RoutineTemplateCatchUpPolicy;
    }
  }

  if (raw.activityGatePolicy !== undefined) {
    const activityGatePolicy = asString(raw.activityGatePolicy);
    if (!activityGatePolicy || !ACTIVITY_GATE_SET.has(activityGatePolicy)) {
      errors.push(
        `${prefix}/${ROUTINE_ENTRYPOINT} defaultPolicies.activityGatePolicy must be one of ${ROUTINE_TEMPLATE_ACTIVITY_GATE_POLICIES.join(", ")}.`,
      );
    } else {
      policies.activityGatePolicy = activityGatePolicy as RoutineTemplateActivityGatePolicy;
    }
  }

  return policies;
}

function parseSetupFields(
  raw: unknown,
  prefix: string,
  errors: string[],
): RoutineTemplateSetupField[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) {
    errors.push(`${prefix}/${ROUTINE_ENTRYPOINT} setupFields must be an array.`);
    return [];
  }

  const fields: RoutineTemplateSetupField[] = [];
  const seenKeys = new Set<string>();

  for (let i = 0; i < raw.length; i += 1) {
    const item = raw[i];
    const itemPrefix = `${prefix}/${ROUTINE_ENTRYPOINT} setupFields[${i}]`;
    if (!isPlainRecord(item)) {
      errors.push(`${itemPrefix} must be an object.`);
      continue;
    }

    const key = asString(item.key);
    if (!key || !SETUP_FIELD_KEY_PATTERN.test(key)) {
      errors.push(`${itemPrefix}.key must match ${SETUP_FIELD_KEY_PATTERN.source}.`);
      continue;
    }
    if (seenKeys.has(key)) {
      errors.push(`${itemPrefix} has duplicate setupField key "${key}".`);
      continue;
    }
    seenKeys.add(key);

    const label = asString(item.label);
    if (!label) {
      errors.push(`${itemPrefix}.label must be a non-empty string.`);
      continue;
    }

    const typeRaw = item.type === undefined ? "text" : asString(item.type);
    if (typeRaw !== "text" && typeRaw !== "select") {
      errors.push(`${itemPrefix}.type must be "text" or "select".`);
      continue;
    }

    const field: RoutineTemplateSetupField = {
      key,
      label,
      type: typeRaw,
    };

    if (item.placeholder !== undefined) {
      const placeholder = asString(item.placeholder);
      if (!placeholder) {
        errors.push(`${itemPrefix}.placeholder must be a non-empty string.`);
      } else {
        field.placeholder = placeholder;
      }
    }

    if (item.hint !== undefined) {
      const hint = asString(item.hint);
      if (!hint) {
        errors.push(`${itemPrefix}.hint must be a non-empty string.`);
      } else {
        field.hint = hint;
      }
    }

    if (item.autoFillFrom !== undefined) {
      const autoFillFrom = asString(item.autoFillFrom);
      if (!autoFillFrom) {
        errors.push(`${itemPrefix}.autoFillFrom must be a non-empty string.`);
      } else {
        field.autoFillFrom = autoFillFrom;
      }
    }

    if (item.required !== undefined) {
      const required = asBoolean(item.required);
      if (required === null) {
        errors.push(`${itemPrefix}.required must be a boolean.`);
      } else {
        field.required = required;
      }
    }

    if (item.default !== undefined) {
      const defaultVal = asString(item.default);
      if (!defaultVal) {
        errors.push(`${itemPrefix}.default must be a non-empty string.`);
      } else {
        field.default = defaultVal;
      }
    }

    if (typeRaw === "select") {
      if (!Array.isArray(item.options) || item.options.length === 0) {
        errors.push(`${itemPrefix}.options must be a non-empty array for select fields.`);
      } else {
        const options: RoutineTemplateSetupFieldOption[] = [];
        const seenOptionValues = new Set<string>();
        for (let j = 0; j < item.options.length; j += 1) {
          const opt = item.options[j];
          if (!isPlainRecord(opt)) {
            errors.push(`${itemPrefix}.options[${j}] must be an object.`);
            continue;
          }
          const optValue = asString(opt.value);
          const optLabel = asString(opt.label);
          if (!optValue || !optLabel) {
            errors.push(`${itemPrefix}.options[${j}] must include non-empty value and label.`);
            continue;
          }
          if (seenOptionValues.has(optValue)) {
            errors.push(`${itemPrefix}.options[${j}] has duplicate value "${optValue}".`);
            continue;
          }
          seenOptionValues.add(optValue);
          options.push({ value: optValue, label: optLabel });
        }
        field.options = options;

        if (field.default && !seenOptionValues.has(field.default)) {
          errors.push(
            `${itemPrefix}.default "${field.default}" does not match any option value.`,
          );
        }
      }
    } else if (item.options !== undefined) {
      errors.push(`${itemPrefix}.options is only allowed when type is "select".`);
    }

    fields.push(field);
  }

  return fields;
}

function validateInstructionPlaceholders(
  instructions: string,
  setupFields: RoutineTemplateSetupField[],
  prefix: string,
  errors: string[],
) {
  const allowedKeys = new Set<string>();
  for (const field of setupFields) {
    allowedKeys.add(field.key);
    if (field.type === "select") {
      allowedKeys.add(`${field.key}_label`);
    }
  }

  const usedPlaceholders = extractRoutineTemplatePlaceholders(instructions);
  for (const placeholder of usedPlaceholders) {
    if (!allowedKeys.has(placeholder)) {
      errors.push(
        `${prefix}/${ROUTINE_ENTRYPOINT} references undeclared placeholder "{{${placeholder}}}".`,
      );
    }
  }

  for (const field of setupFields) {
    const used = usedPlaceholders.includes(field.key)
      || (field.type === "select" && usedPlaceholders.includes(`${field.key}_label`));
    if (!used) {
      errors.push(
        `${prefix}/${ROUTINE_ENTRYPOINT} declares unused setupField "${field.key}".`,
      );
    }
  }
}

async function collectTemplateFiles(
  packageDir: string,
  templateDir: string,
  prefix: string,
  errors: string[],
): Promise<RoutineCatalogFile[]> {
  const files: RoutineCatalogFile[] = [];
  const templateRoot = await fs.realpath(templateDir);

  async function visit(dir: string) {
    for (const entry of await sortedDirEntries(dir)) {
      const absolutePath = path.join(dir, entry.name);
      const lstat = await fs.lstat(absolutePath);
      let stat = lstat;

      if (lstat.isSymbolicLink()) {
        let realPath: string;
        try {
          realPath = await fs.realpath(absolutePath);
          stat = await fs.stat(absolutePath);
        } catch {
          errors.push(`${relativePackagePath(packageDir, absolutePath)} is a broken symlink.`);
          continue;
        }
        if (!isPathInside(templateRoot, realPath)) {
          errors.push(
            `${relativePackagePath(packageDir, absolutePath)} points outside its template directory.`,
          );
          continue;
        }
        if (stat.isDirectory()) {
          errors.push(
            `${relativePackagePath(packageDir, absolutePath)} is a directory symlink; copy files into the template directory instead.`,
          );
          continue;
        }
      }

      if (stat.isDirectory()) {
        await visit(absolutePath);
        continue;
      }
      if (!stat.isFile()) continue;

      const relativePath = toPosixPath(path.relative(templateDir, absolutePath));
      if (path.isAbsolute(relativePath) || relativePath.split("/").includes("..")) {
        errors.push(`${prefix}/${relativePath} has an invalid inventory path.`);
        continue;
      }
      if (stat.size > MAX_CATALOG_FILE_BYTES) {
        errors.push(`${prefix}/${relativePath} exceeds ${MAX_CATALOG_FILE_BYTES} bytes.`);
      }

      const contents = await fs.readFile(absolutePath);
      files.push({
        path: relativePath,
        kind: classifyCatalogFile(relativePath),
        sizeBytes: stat.size,
        sha256: sha256(contents),
      });
    }
  }

  await visit(templateDir);
  files.sort((a, b) => {
    if (a.path === ROUTINE_ENTRYPOINT) return -1;
    if (b.path === ROUTINE_ENTRYPOINT) return 1;
    return a.path.localeCompare(b.path);
  });

  if (!files.some((file) => file.path === ROUTINE_ENTRYPOINT && file.kind === "routine")) {
    errors.push(`${prefix} inventory does not contain ${ROUTINE_ENTRYPOINT}.`);
  }

  return files;
}

function classifyCatalogFile(relativePath: string): RoutineCatalogFileKind {
  if (relativePath === ROUTINE_ENTRYPOINT) return "routine";
  if (relativePath === SAMPLE_OUTPUT_FILENAME) return "sample-output";
  if (relativePath.endsWith(".md") || relativePath.endsWith(".mdx")) return "markdown";
  return "other";
}

function buildContentHash(files: RoutineCatalogFile[]): string {
  const hashInput = files.map((file) => ({
    path: file.path,
    sha256: file.sha256,
  }));
  return `sha256:${sha256(Buffer.from(JSON.stringify(hashInput)))}`;
}

function estimateReadMinutes(instructions: string): number {
  const words = instructions.trim().split(/\s+/).filter(Boolean).length;
  return Math.max(1, Math.ceil(words / 220));
}

function readStringArrayField(
  value: unknown,
  field: string,
  prefix: string,
  errors: string[],
): string[] {
  const parsed = asStringArray(value);
  if (!parsed) {
    errors.push(`${prefix}/${ROUTINE_ENTRYPOINT} frontmatter field ${field} must be an array of strings.`);
    return [];
  }
  return parsed;
}

function readConnectionArrayField(
  value: unknown,
  field: string,
  prefix: string,
  errors: string[],
): string[] {
  const list = readStringArrayField(value, field, prefix, errors);
  for (const conn of list) {
    if (!CONNECTION_SLUG_PATTERN.test(conn)) {
      errors.push(
        `${prefix}/${ROUTINE_ENTRYPOINT} ${field} entry "${conn}" must be a lowercase slug.`,
      );
    }
  }
  return list;
}

function collectUniquenessErrors(templates: RoutineCatalogTemplateEntry[], errors: string[]) {
  collectDuplicateErrors(templates, "id", errors);
  collectDuplicateErrors(templates, "key", errors);
  collectDuplicateErrors(templates, "slug", errors);
}

function collectDuplicateErrors(
  templates: RoutineCatalogTemplateEntry[],
  field: "id" | "key" | "slug",
  errors: string[],
) {
  const seen = new Map<string, string>();
  for (const template of templates) {
    const value = template[field];
    const first = seen.get(value);
    if (first) {
      errors.push(`Duplicate catalog ${field} "${value}" in ${first} and ${template.path}.`);
      continue;
    }
    seen.set(value, template.path);
  }
}

async function sortedDirEntries(dir: string) {
  return (await fs.readdir(dir, { withFileTypes: true })).sort((a, b) =>
    a.name.localeCompare(b.name),
  );
}

function sameManifestExceptGeneratedAt(
  a: RoutineCatalogManifest,
  b: RoutineCatalogManifest,
) {
  return JSON.stringify({ ...a, generatedAt: "" }) === JSON.stringify({ ...b, generatedAt: "" });
}

function sha256(contents: Buffer) {
  return createHash("sha256").update(contents).digest("hex");
}

function relativePackagePath(packageDir: string, absolutePath: string) {
  return toPosixPath(path.relative(packageDir, absolutePath));
}

function toPosixPath(input: string) {
  return input.split(path.sep).join("/");
}

function isPathInside(parent: string, child: string) {
  const relativePath = path.relative(parent, child);
  return relativePath === "" || (!relativePath.startsWith("..") && !path.isAbsolute(relativePath));
}

function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}
