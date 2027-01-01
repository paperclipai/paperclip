#!/usr/bin/env node
/**
 * Decision View Quality Eval & Linter CLI
 *
 * Usage:
 *   node scripts/eval-decision-views.mjs                # Lint all 12 archetypes + negative-control baseline
 *   node scripts/eval-decision-views.mjs --gym run-01   # Lint all blind agent JSON runs in gym-runs/<run-id>/
 *   node scripts/eval-decision-views.mjs --json         # Emit JSON scorecard
 *   node scripts/eval-decision-views.mjs --live --scenario launch-copy-review
 *                                                       # Generate a fresh view via API using the design guide & lint it
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..");

const labDir = path.join(repoRoot, "ui/storybook/support/decision-view-eval-lab");
const [{ ARCHETYPES_1_TO_4 }, { ARCHETYPES_5_TO_8 }, { ARCHETYPES_9_TO_12 }, { BEFORE_UNGUIDED_BASELINE }, { lintDecisionView, formatLintScorecard }] =
  await Promise.all([
    import(path.join(labDir, "archetypes-1-to-4.ts")),
    import(path.join(labDir, "archetypes-5-to-8.ts")),
    import(path.join(labDir, "archetypes-9-to-12.ts")),
    import(path.join(labDir, "before-baseline.ts")),
    import(path.join(labDir, "design-lint.ts")),
  ]);
const ALL_DECISION_VIEW_ARCHETYPES = [
  ...ARCHETYPES_1_TO_4,
  ...ARCHETYPES_5_TO_8,
  ...ARCHETYPES_9_TO_12,
];

const args = process.argv.slice(2);
const asJson = args.includes("--json");
const liveMode = args.includes("--live");
const gymIdx = args.indexOf("--gym");
const gymRunId = gymIdx >= 0 ? args[gymIdx + 1] : null;
const scenarioIdx = args.indexOf("--scenario");
const scenarioSlug = scenarioIdx >= 0 ? args[scenarioIdx + 1] : "launch-copy-review";

if (gymRunId) {
  const gymDir = path.join(labDir, "gym-runs", gymRunId);
  if (!fs.existsSync(gymDir)) {
    console.error(`Error: gym run directory not found: ${gymDir}`);
    process.exit(1);
  }
  const files = fs
    .readdirSync(gymDir)
    .filter((f) => f.endsWith(".json"))
    .sort();
  const gymResults = files.map((file) => {
    const raw = JSON.parse(fs.readFileSync(path.join(gymDir, file), "utf8"));
    const payload = raw.payload ?? raw;
    return {
      file,
      id: raw.id || file.replace(/\.json$/, ""),
      domain: raw.domain || "",
      label: `${raw.id || file} · ${raw.domain ? `${raw.domain} — ` : ""}${raw.scenarioTitle || payload.title || file}`,
      result: lintDecisionView({ html: payload.html || "", data: payload.data ?? null }),
    };
  });
  if (asJson) {
    console.log(JSON.stringify({ gymRunId, results: gymResults }, null, 2));
  } else {
    console.log(formatLintScorecard(gymResults));
  }
  process.exit(gymResults.every((r) => r.result.pass) ? 0 : 1);
}

if (liveMode) {
  const target =
    ALL_DECISION_VIEW_ARCHETYPES.find((a) => a.slug === scenarioSlug || a.id === scenarioSlug) ||
    ALL_DECISION_VIEW_ARCHETYPES[0];
  const guidePath = path.join(repoRoot, "skills/paperclip/references/decision-view-design-guide.md");
  const guide = fs.readFileSync(guidePath, "utf8");
  const apiKey = process.env.OPENAI_API_KEY || process.env.ANTHROPIC_API_KEY;
  if (!apiKey) {
    console.error("Error: --live mode requires OPENAI_API_KEY or ANTHROPIC_API_KEY in the environment.");
    process.exit(1);
  }
  const prompt = [
    "You are generating HTML for Paperclip's request_decision_view tool.",
    "Follow the design guide strictly and return ONLY raw HTML (no markdown fences).",
    "",
    guide,
    "",
    `Task title: ${target.title}`,
    `Task prompt: ${target.prompt}`,
    `Initial window.paperclip.data JSON:\n${JSON.stringify(target.data, null, 2)}`,
  ].join("\n");

  let html = "";
  if (process.env.OPENAI_API_KEY) {
    const res = await fetch("https://api.openai.com/v1/chat/completions", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${process.env.OPENAI_API_KEY}`,
      },
      body: JSON.stringify({
        model: process.env.DECISION_VIEW_EVAL_MODEL || "gpt-4.1-mini",
        messages: [{ role: "user", content: prompt }],
      }),
    });
    if (!res.ok) {
      const errText = await res.text();
      console.error(`OpenAI API error (${res.status}): ${errText}`);
      process.exit(1);
    }
    const json = await res.json();
    html = json.choices?.[0]?.message?.content || "";
  } else {
    const res = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-api-key": process.env.ANTHROPIC_API_KEY,
        "anthropic-version": "2023-06-01",
      },
      body: JSON.stringify({
        model: process.env.DECISION_VIEW_EVAL_MODEL || "claude-sonnet-4-20250514",
        max_tokens: 4096,
        messages: [{ role: "user", content: prompt }],
      }),
    });
    if (!res.ok) {
      const errText = await res.text();
      console.error(`Anthropic API error (${res.status}): ${errText}`);
      process.exit(1);
    }
    const json = await res.json();
    html = json.content?.[0]?.text || "";
  }
  if (!html.trim()) {
    console.error("Provider returned an empty response body; cannot grade decision view.");
    process.exit(1);
  }
  html = html.replace(/^```html\s*/i, "").replace(/```\s*$/, "").trim();
  const result = lintDecisionView({ html, data: target.data });
  if (asJson) {
    console.log(JSON.stringify({ scenario: target.id, result, htmlLength: html.length }, null, 2));
  } else {
    console.log(formatLintScorecard([{ label: `LIVE: ${target.id}`, result }]));
  }
  process.exit(result.pass ? 0 : 1);
}

const archetypeResults = ALL_DECISION_VIEW_ARCHETYPES.map((a) => ({
  id: a.id,
  label: `${String(a.number).padStart(2, "0")} · ${a.name}`,
  result: lintDecisionView({ html: a.html, data: a.data }),
}));

const baselineResult = lintDecisionView({
  html: BEFORE_UNGUIDED_BASELINE.html,
  data: BEFORE_UNGUIDED_BASELINE.data,
});

if (asJson) {
  console.log(
    JSON.stringify(
      {
        archetypes: archetypeResults,
        negativeControlBaseline: { id: BEFORE_UNGUIDED_BASELINE.id, result: baselineResult },
      },
      null,
      2,
    ),
  );
} else {
  console.log(formatLintScorecard(archetypeResults));
  console.log("");
  console.log(
    `Negative control (${BEFORE_UNGUIDED_BASELINE.id}): ${baselineResult.pass ? "UNEXPECTED PASS" : "EXPECTED FAIL"} (${baselineResult.score}/100, ${baselineResult.errors} err, ${baselineResult.warnings} warn)`,
  );
}

const allPassed = archetypeResults.every((r) => r.result.pass);
const baselineFailedAsExpected = !baselineResult.pass;
process.exit(allPassed && baselineFailedAsExpected ? 0 : 1);
