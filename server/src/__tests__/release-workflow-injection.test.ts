import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";
import { describe, expect, it } from "vitest";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");

function collectRunInputsInterpolations(workflowFile: string): string[] {
  const raw = fs.readFileSync(path.join(repoRoot, workflowFile), "utf8");
  const doc = parse(raw) as { jobs?: Record<string, { steps?: Array<{ name?: string; run?: string }> }> };
  const violations: string[] = [];
  for (const [jobId, job] of Object.entries(doc.jobs ?? {})) {
    for (const step of job.steps ?? []) {
      if (typeof step.run !== "string") continue;
      const matches = step.run.match(/\$\{\{[^}]*\b(?:inputs\.|needs\.[^}]*\.outputs\.)[^}]*\}\}/g);
      if (matches) {
        violations.push(`${workflowFile}:${jobId}:${step.name ?? "unnamed"} -> ${matches.join(", ")}`);
      }
    }
  }
  return violations;
}

describe("release workflow script injection guard", () => {
  it("never interpolates ${{ inputs.* }} or ${{ needs.*.outputs.* }} directly inside shell run: blocks", () => {
    expect(collectRunInputsInterpolations(".github/workflows/release-smoke.yml")).toEqual([]);
    expect(collectRunInputsInterpolations(".github/workflows/release.yml")).toEqual([]);
  });
});
