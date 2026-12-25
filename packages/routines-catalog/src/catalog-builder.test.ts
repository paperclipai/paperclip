import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  buildCatalogManifest,
  validateCatalog,
  writeCatalogManifest,
} from "./catalog-builder.js";

const tempDirs: string[] = [];

async function makeTempPackageDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-routines-catalog-"));
  tempDirs.push(dir);
  await fs.writeFile(
    path.join(dir, "package.json"),
    JSON.stringify({ name: "@paperclipai/routines-catalog", version: "0.1.0" }, null, 2),
    "utf8",
  );
  return dir;
}

async function writeRoutineFixture(
  packageDir: string,
  slug: string,
  content: string,
  sampleOutput?: string,
) {
  const dir = path.join(packageDir, "catalog", "bundled", slug);
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(dir, "ROUTINE.md"), content, "utf8");
  if (sampleOutput !== undefined) {
    await fs.writeFile(path.join(dir, "sample-output.md"), sampleOutput, "utf8");
  }
}

const VALID_ROUTINE_MD = `---
key: paperclipai/routines/daily-check
slug: daily-check
name: Daily check
tagline: Runs a crisp daily check across the configured environment.
category: engineering
icon: flask-conical
recommendedRole: qa
tags:
  - qa
defaultSchedule:
  frequency: daily
  hour: 8
  minute: 15
requiredConnections:
  - github
setupFields:
  - key: target_env
    label: Target environment
    type: text
    required: true
---

Check health for \`{{target_env}}\` and report failures.
`;

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

describe("routines catalog builder", () => {
  it("builds, writes, validates freshness, and detects staleness on content edits", async () => {
    const packageDir = await makeTempPackageDir();
    await writeRoutineFixture(packageDir, "daily-check", VALID_ROUTINE_MD, "**All checks green.**\n");

    const written = await writeCatalogManifest(packageDir);
    expect(written.errors).toEqual([]);
    expect(written.manifest.templates).toHaveLength(1);
    const entry = written.manifest.templates[0]!;
    expect(entry.defaultCadenceLabel).toBe("Daily at 8:15 AM");
    expect(entry.defaultCronExpression).toBe("15 8 * * *");
    expect(entry.hasSampleOutput).toBe(true);
    expect(entry.contentHash).toMatch(/^sha256:[a-f0-9]{64}$/);

    const validResult = await validateCatalog(packageDir);
    expect(validResult.errors).toEqual([]);
    expect(validResult.manifest.generatedAt).toBe(written.manifest.generatedAt);

    // Mutating the routine must invalidate freshness and change contentHash
    await writeRoutineFixture(
      packageDir,
      "daily-check",
      VALID_ROUTINE_MD.replace("report failures", "open a fix PR"),
      "**All checks green.**\n",
    );
    const staleResult = await validateCatalog(packageDir);
    expect(staleResult.errors.some((e) => e.includes("stale"))).toBe(true);
    expect(staleResult.manifest.templates[0]!.contentHash).not.toBe(entry.contentHash);
  });

  it("rejects undeclared placeholders and unused setupFields", async () => {
    const packageDir = await makeTempPackageDir();
    await writeRoutineFixture(
      packageDir,
      "bad-placeholders",
      `---
name: Bad placeholders
tagline: Tests placeholder validation.
category: engineering
icon: bug
defaultSchedule:
  frequency: hourly
setupFields:
  - key: declared_only
    label: Declared only
    type: text
---

Uses {{undeclared_key}} instead.
`,
    );

    const result = await buildCatalogManifest({ packageDir });
    expect(result.errors.some((e) => e.includes('undeclared placeholder "{{undeclared_key}}"'))).toBe(true);
    expect(result.errors.some((e) => e.includes('unused setupField "declared_only"'))).toBe(true);
  });

  it("rejects invalid category, icon, schedule, and select defaults", async () => {
    const packageDir = await makeTempPackageDir();
    await writeRoutineFixture(
      packageDir,
      "bad-metadata",
      `---
name: Bad metadata
tagline: Tests strict schema validation.
category: unknown-cat
icon: rocket
defaultSchedule:
  frequency: weekly
  hour: 25
setupFields:
  - key: mode
    label: Mode
    type: select
    default: nonexistent
    options:
      - value: fast
        label: Fast
---

Run in {{mode}} mode.
`,
    );

    const result = await buildCatalogManifest({ packageDir });
    expect(result.errors.some((e) => e.includes("category must be one of"))).toBe(true);
    expect(result.errors.some((e) => e.includes("icon must be one of"))).toBe(true);
    expect(result.errors.some((e) => e.includes("hour"))).toBe(true);
    expect(result.errors.some((e) => e.includes("dayOfWeek"))).toBe(true);
    expect(result.errors.some((e) => e.includes('does not match any option value'))).toBe(true);
  });

  it("rejects misplaced ROUTINE.md files outside catalog/bundled/<slug>/", async () => {
    const packageDir = await makeTempPackageDir();
    await writeRoutineFixture(packageDir, "daily-check", VALID_ROUTINE_MD);
    const misplacedDir = path.join(packageDir, "catalog", "optional", "oops");
    await fs.mkdir(misplacedDir, { recursive: true });
    await fs.writeFile(path.join(misplacedDir, "ROUTINE.md"), VALID_ROUTINE_MD, "utf8");

    const result = await buildCatalogManifest({ packageDir });
    expect(
      result.errors.some((e) => e.includes("is not under catalog/bundled/<slug>/ROUTINE.md")),
    ).toBe(true);
  });
});
