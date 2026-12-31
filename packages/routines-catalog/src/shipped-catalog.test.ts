import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { validateCatalog } from "./catalog-builder.js";
import {
  findBundledRoutineTemplate,
  getBundledRoutineCatalog,
  listBundledRoutineTemplates,
  readBundledRoutineTemplateContent,
  renderRoutineTemplateInstructions,
  routineTemplateScheduleToCron,
} from "./index.js";

const PACKAGE_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

const EXPECTED_TEMPLATES = [
  {
    slug: "morning-open-loops",
    key: "paperclipai/routines/morning-open-loops",
    category: "chief-of-staff",
    icon: "sunrise",
    cron: "30 7 * * 1-5",
    cadence: "Weekdays at 7:30 AM",
    requiredConnections: [],
    optionalConnections: [],
    recommendedSkills: [],
    setupFieldKeys: [],
    hasSampleOutput: true,
  },
  {
    slug: "hourly-pr-followup",
    key: "paperclipai/routines/hourly-pr-followup",
    category: "engineering",
    icon: "git-pull-request",
    cron: "0 * * * *",
    cadence: "Every hour",
    requiredConnections: ["github"],
    optionalConnections: ["slack"],
    recommendedSkills: ["paperclipai/bundled/software-development/github-pr-workflow"],
    setupFieldKeys: [],
    hasSampleOutput: true,
  },
  {
    slug: "daily-staging-qa-smoke",
    key: "paperclipai/routines/daily-staging-qa-smoke",
    category: "engineering",
    icon: "flask-conical",
    cron: "30 6 * * *",
    cadence: "Daily at 6:30 AM",
    requiredConnections: ["github"],
    optionalConnections: [],
    recommendedSkills: ["paperclipai/bundled/quality/qa-acceptance"],
    setupFieldKeys: [],
    hasSampleOutput: false,
  },
  {
    slug: "sentry-triage-repair",
    key: "paperclipai/routines/sentry-triage-repair",
    category: "quality-ops",
    icon: "bug",
    cron: "0 */6 * * *",
    cadence: "Every 6 hours",
    requiredConnections: ["sentry", "github"],
    optionalConnections: [],
    recommendedSkills: [],
    setupFieldKeys: [],
    hasSampleOutput: false,
  },
  {
    slug: "daily-discord-briefing",
    key: "paperclipai/routines/daily-discord-briefing",
    category: "community",
    icon: "message-square",
    cron: "0 6 * * *",
    cadence: "Daily at 6:00 AM",
    requiredConnections: ["discord"],
    optionalConnections: [],
    recommendedSkills: [],
    setupFieldKeys: [],
    hasSampleOutput: false,
  },
  {
    slug: "support-queue-rollup",
    key: "paperclipai/routines/support-queue-rollup",
    category: "support",
    icon: "life-buoy",
    cron: "0 9 * * 1-5",
    cadence: "Weekdays at 9:00 AM",
    requiredConnections: ["plain"],
    optionalConnections: [],
    recommendedSkills: [],
    setupFieldKeys: [],
    hasSampleOutput: false,
  },
  {
    slug: "weekly-docs-drift-audit",
    key: "paperclipai/routines/weekly-docs-drift-audit",
    category: "engineering",
    icon: "file-text",
    cron: "0 9 * * 1",
    cadence: "Mondays at 9:00 AM",
    requiredConnections: ["github"],
    optionalConnections: [],
    recommendedSkills: ["paperclipai/bundled/docs/doc-maintenance"],
    setupFieldKeys: [],
    hasSampleOutput: false,
  },
] as const;

describe("shipped routines catalog", () => {
  it("has a fresh, valid generated/catalog.json manifest", async () => {
    const result = await validateCatalog(PACKAGE_DIR);
    expect(result.errors).toEqual([]);
    expect(result.manifest.schemaVersion).toBe(1);
    expect(result.manifest.packageName).toBe("@paperclipai/routines-catalog");
    expect(result.manifest.templates).toHaveLength(7);
  });

  it("exposes all 7 bundled templates with the exact contracted metadata", () => {
    const manifest = getBundledRoutineCatalog();
    expect(manifest.schemaVersion).toBe(1);
    expect(manifest.packageName).toBe("@paperclipai/routines-catalog");

    const templates = listBundledRoutineTemplates();
    expect(templates).toHaveLength(EXPECTED_TEMPLATES.length);

    for (const expected of EXPECTED_TEMPLATES) {
      const actual = templates.find((item) => item.slug === expected.slug);
      expect(actual, `missing template ${expected.slug}`).toBeDefined();
      if (!actual) continue;

      expect(actual.key).toBe(expected.key);
      expect(actual.category).toBe(expected.category);
      expect(actual.icon).toBe(expected.icon);
      expect(actual.defaultCronExpression).toBe(expected.cron);
      expect(routineTemplateScheduleToCron(actual.defaultSchedule)).toBe(expected.cron);
      expect(actual.defaultCadenceLabel).toBe(expected.cadence);
      expect(actual.requiredConnections).toEqual([...expected.requiredConnections]);
      expect(actual.optionalConnections).toEqual([...expected.optionalConnections]);
      expect(actual.recommendedSkills).toEqual([...expected.recommendedSkills]);
      expect(actual.setupFields.map((field) => field.key)).toEqual([...expected.setupFieldKeys]);
      expect(actual.hasSampleOutput).toBe(expected.hasSampleOutput);
      expect(actual.contentHash).toMatch(/^sha256:[a-f0-9]{64}$/);
    }
  });

  it("finds templates case-insensitively by key, id, or slug", () => {
    expect(findBundledRoutineTemplate("morning-open-loops")?.slug).toBe("morning-open-loops");
    expect(findBundledRoutineTemplate("MORNING-OPEN-LOOPS")?.slug).toBe("morning-open-loops");
    expect(findBundledRoutineTemplate("paperclipai/routines/hourly-pr-followup")?.slug).toBe(
      "hourly-pr-followup",
    );
    expect(findBundledRoutineTemplate("PAPERCLIPAI/ROUTINES/HOURLY-PR-FOLLOWUP")?.slug).toBe(
      "hourly-pr-followup",
    );
    expect(findBundledRoutineTemplate("paperclipai:routines:sentry-triage-repair")?.slug).toBe(
      "sentry-triage-repair",
    );
    expect(findBundledRoutineTemplate("")).toBeNull();
    expect(findBundledRoutineTemplate("does-not-exist")).toBeNull();
  });

  it("reads and caches template markdown and sample outputs from disk", () => {
    const first = readBundledRoutineTemplateContent("morning-open-loops");
    const second = readBundledRoutineTemplateContent("PAPERCLIPAI/ROUTINES/MORNING-OPEN-LOOPS");

    expect(first).not.toBeNull();
    expect(first).toBe(second);
    expect(first!.instructions.length).toBeGreaterThan(100);
    expect(first!.instructions.startsWith("---")).toBe(false);
    expect(first!.rawMarkdown.startsWith("---\n")).toBe(true);
    expect(first!.sampleOutput).toContain("Morning open loops");

    const prContent = readBundledRoutineTemplateContent("hourly-pr-followup");
    expect(prContent?.sampleOutput).toContain("PR follow-up");

    const docsContent = readBundledRoutineTemplateContent("weekly-docs-drift-audit");
    expect(docsContent?.sampleOutput).toBeNull();

    expect(readBundledRoutineTemplateContent("nonexistent")).toBeNull();
  });

  it("ships all 7 bundled templates with zero setupFields and zero template placeholders", () => {
    for (const template of listBundledRoutineTemplates()) {
      expect(template.setupFields, `setupFields in ${template.slug}`).toEqual([]);
      const content = readBundledRoutineTemplateContent(template.key);
      expect(content).not.toBeNull();
      expect(content!.instructions, `placeholder in ${template.slug}`).not.toContain("{{");
      expect(content!.instructions, `placeholder in ${template.slug}`).not.toContain("}}");
      const rendered = renderRoutineTemplateInstructions(content!.instructions, {}, []);
      expect(rendered.unresolvedKeys, `unresolved placeholders in ${template.slug}`).toEqual([]);
      expect(rendered.rendered).toBe(content!.instructions);
    }
  });

  it("keeps the morning-open-loops briefing invariants and clean sample output", () => {
    const template = findBundledRoutineTemplate("morning-open-loops")!;
    const content = readBundledRoutineTemplateContent(template.key)!;
    expect(template.setupFields).toEqual([]);
    expect(content.instructions).toContain("Available connections (with memory overrides)");
    expect(content.instructions).toContain("user preferences and exclusions saved in memory");
    expect(content.instructions).toContain("Let old open loops fall off unless important");
    expect(content.instructions).toContain("Group related loops clearly");
    expect(content.instructions).toContain("Never show raw UUIDs in user-facing text");
    expect(content.instructions).toContain("Mirror the exact briefing in both Chat and this routine task");

    const sample = content.sampleOutput!;
    expect(sample).toContain("Morning open loops");
    expect(sample).toContain("**Billing reliability rollout**");
    expect(sample).toContain("**Operations & access**");
    expect(sample).toContain("**Recommendations**");
    expect(sample).not.toMatch(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/i);
  });

  it("keeps the scoped PR workflow invariants in hourly-pr-followup without template variables", () => {
    const template = findBundledRoutineTemplate("hourly-pr-followup")!;
    const content = readBundledRoutineTemplateContent(template.key)!;
    expect(template.setupFields).toEqual([]);
    expect(content.instructions).toContain("connected GitHub account");
    expect(content.instructions).toContain("selected project's linked repositories");
    expect(content.instructions).toContain("Skip other or unverified authors without action");
    expect(content.instructions).toContain("Pending, failed or missing required checks or reviews block merge and queue entry");
    expect(content.instructions).toContain("If the head changes, discard stale evidence");
    expect(content.instructions).toContain("wait for authenticated approval");
    expect(content.instructions).toContain("Merge or enqueue immediately once all gates pass");
    expect(content.instructions).toContain("Requeue only after the cause clears");
    expect(content.instructions).toContain("all its required PRs have merged and every requested outcome");
  });

  it("matches every manifest file inventory hash and size against disk", () => {
    for (const template of listBundledRoutineTemplates()) {
      for (const file of template.files) {
        const raw = fs.readFileSync(path.join(PACKAGE_DIR, template.path, file.path));
        expect(file.sizeBytes, `${template.key}/${file.path}`).toBe(raw.byteLength);
        expect(file.sha256, `${template.key}/${file.path}`).toBe(
          createHash("sha256").update(raw).digest("hex"),
        );
      }
    }
  });

  it("only recommends skill keys that exist in @paperclipai/skills-catalog", () => {
    const skillsCatalogPath = path.resolve(PACKAGE_DIR, "../skills-catalog/generated/catalog.json");
    const skillsCatalog = JSON.parse(fs.readFileSync(skillsCatalogPath, "utf8")) as {
      skills: Array<{ key: string }>;
    };
    const knownSkillKeys = new Set(skillsCatalog.skills.map((skill) => skill.key));

    for (const template of listBundledRoutineTemplates()) {
      for (const skillKey of template.recommendedSkills) {
        expect(knownSkillKeys.has(skillKey), `${template.key} references unknown skill ${skillKey}`).toBe(true);
      }
    }
  });
});
