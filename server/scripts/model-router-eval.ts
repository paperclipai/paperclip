/**
 * Offline check of the model router on real code-change work, before any agent uses it.
 *
 * Each non-merge commit stands in for one finished code-change task: its
 * subject and body are the brief, and its size (lines and files changed) is a
 * rough proxy for how hard the task was. The script routes every brief through
 * the same catalog and rules the server uses and reports:
 *   - how often hard work would be routed to a light option (the risk),
 *   - whether difficulty scores rise with real change size,
 *   - the projected cost against always running the baseline.
 *
 * It reads git only. No database, no network, no model calls.
 *
 *   pnpm exec tsx server/scripts/model-router-eval.ts [--commits 400] [--baseline gpt-6-sol@high] [--json out.json]
 */
import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { candidateKey, extractModelRouterFeatures, heuristicModelRouterDecision } from "@paperclipai/shared";
import { codexModelRouterCatalog } from "../src/services/model-router.js";

function arg(name: string, fallback: string): string {
  const index = process.argv.indexOf(`--${name}`);
  return index >= 0 && process.argv[index + 1] ? process.argv[index + 1]! : fallback;
}

const commitCount = Number(arg("commits", "400"));
const [baselineModel, baselineEffort] = arg("baseline", "gpt-6-sol@high").split("@");
const jsonOut = process.argv.includes("--json") ? arg("json", "") : "";
const repo = arg("repo", process.cwd());

type Sample = { sha: string; subject: string; body: string; lines: number; files: number };

function readCommits(): Sample[] {
  const separator = "\u001e";
  const raw = execFileSync("git", ["-C", repo, "log", "--no-merges", `-n${commitCount}`, `--format=${separator}%H%x1f%s%x1f%b%x1f`, "--numstat"], { maxBuffer: 256 * 1024 * 1024 }).toString();
  return raw.split(separator).filter(Boolean).map((chunk) => {
    const [sha = "", subject = "", body = "", numstat = ""] = chunk.split("\u001f");
    let lines = 0;
    let files = 0;
    for (const row of numstat.split("\n")) {
      const [added, removed, path] = row.trim().split("\t");
      if (!path || /(^|\/)(pnpm-lock\.yaml|.*\.snap|.*\.lock)$/.test(path)) continue;
      files += 1;
      lines += (Number(added) || 0) + (Number(removed) || 0);
    }
    return { sha: sha.slice(0, 10), subject, body: body.replace(/^(Co-Authored-By|Signed-off-by|Refs|Fixes|Closes):.*$/gim, "").trim(), lines, files };
  }).filter((sample) => sample.files > 0);
}

/** Size class from the change itself: the ground-truth proxy. */
function sizeClass(sample: Sample): "small" | "medium" | "large" {
  if (sample.lines <= 40 && sample.files <= 3) return "small";
  if (sample.lines >= 400 || sample.files >= 12) return "large";
  return "medium";
}

function spearman(xs: number[], ys: number[]): number {
  const rank = (values: number[]) => {
    const order = values.map((value, index) => ({ value, index })).sort((a, b) => a.value - b.value);
    const ranks = new Array<number>(values.length);
    for (let i = 0; i < order.length;) {
      let j = i;
      while (j + 1 < order.length && order[j + 1]!.value === order[i]!.value) j += 1;
      for (let k = i; k <= j; k += 1) ranks[order[k]!.index] = (i + j) / 2;
      i = j + 1;
    }
    return ranks;
  };
  const rx = rank(xs);
  const ry = rank(ys);
  const mean = (values: number[]) => values.reduce((sum, value) => sum + value, 0) / values.length;
  const mx = mean(rx);
  const my = mean(ry);
  let num = 0, dx = 0, dy = 0;
  for (let i = 0; i < rx.length; i += 1) {
    num += (rx[i]! - mx) * (ry[i]! - my);
    dx += (rx[i]! - mx) ** 2;
    dy += (ry[i]! - my) ** 2;
  }
  return dx && dy ? num / Math.sqrt(dx * dy) : 0;
}

const { baseline, candidates } = codexModelRouterCatalog({ baseline: { model: baselineModel!, effort: baselineEffort } });
if (!baseline) throw new Error(`Baseline ${baselineModel}@${baselineEffort} is not a routable subscription model`);

const samples = readCommits();
const rows = samples.map((sample) => {
  const features = extractModelRouterFeatures({ title: sample.subject, description: sample.body });
  const decision = heuristicModelRouterDecision({ features, candidates, baseline, allowAboveBaseline: false });
  return { ...sample, size: sizeClass(sample), family: features.family, difficulty: features.difficulty, signals: features.signals, choice: candidateKey(decision.candidate), costRank: decision.candidate.costRank, capability: decision.candidate.capability };
});

// The task family this pass covers. Every commit is code work, but only briefs
// the router itself classifies as code changes count, as they would in production.
const family = rows.filter((row) => row.family === "code_change");
const lightModel = candidates.find((candidate) => candidate.model !== baseline.model)?.model;
const isLight = (row: (typeof rows)[number]) => row.capability < baseline.capability - 0.15;
const bySize = (size: string) => family.filter((row) => row.size === size);
const share = (part: number, whole: number) => (whole ? `${((part / whole) * 100).toFixed(1)}%` : "n/a");
const projected = family.reduce((sum, row) => sum + row.costRank, 0);
const baselineCost = family.length * baseline.costRank;
const choiceMix = Object.entries(family.reduce<Record<string, number>>((mix, row) => ({ ...mix, [row.choice]: (mix[row.choice] ?? 0) + 1 }), {}))
  .sort((a, b) => b[1] - a[1]);

const summary = {
  baseline: candidateKey(baseline),
  commitsRead: samples.length,
  familyCounts: rows.reduce<Record<string, number>>((counts, row) => ({ ...counts, [row.family]: (counts[row.family] ?? 0) + 1 }), {}),
  codeChange: {
    tasks: family.length,
    sizes: { small: bySize("small").length, medium: bySize("medium").length, large: bySize("large").length },
    difficultyVsLinesSpearman: Number(spearman(family.map((row) => row.difficulty), family.map((row) => row.lines)).toFixed(3)),
    difficultyVsFilesSpearman: Number(spearman(family.map((row) => row.difficulty), family.map((row) => row.files)).toFixed(3)),
    largeRoutedLight: share(bySize("large").filter(isLight).length, bySize("large").length),
    smallRoutedLight: share(bySize("small").filter(isLight).length, bySize("small").length),
    meanDifficulty: Object.fromEntries((["small", "medium", "large"] as const).map((size) => [size, Number((bySize(size).reduce((sum, row) => sum + row.difficulty, 0) / Math.max(1, bySize(size).length)).toFixed(3))])),
    projectedCostVsBaseline: share(projected, baselineCost),
    choiceMix: Object.fromEntries(choiceMix),
    lightModel: lightModel ?? null,
  },
  worstMisses: bySize("large").filter(isLight).sort((a, b) => b.lines - a.lines).slice(0, 10)
    .map((row) => ({ sha: row.sha, subject: row.subject, lines: row.lines, files: row.files, difficulty: row.difficulty, choice: row.choice })),
};

console.log(JSON.stringify(summary, null, 2));
if (jsonOut) writeFileSync(jsonOut, JSON.stringify({ summary, rows }, null, 2));
