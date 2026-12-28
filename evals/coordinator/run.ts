import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { Board } from "./client.js";
import { PROVIDERS, runScenario, type Provider } from "./driver.js";
import { compare, expectationChecks, judge, transcript } from "./judge.js";
import { measure, universalChecks } from "./metrics.js";
import { render, type Comparison, type ResultFile } from "./report.js";
import { scenarios } from "./scenarios.js";
import type { Trace } from "./types.js";

const { values, positionals } = parseArgs({ allowPositionals: true, options: {
  url: { type: "string", default: "http://127.0.0.1:3100" }, agent: { type: "string", default: "claude" }, model: { type: "string" },
  label: { type: "string", default: "local" }, only: { type: "string" }, repeat: { type: "string", default: "1" }, parallel: { type: "string", default: "3" },
  out: { type: "string", default: "coordinator-eval-results" }, commit: { type: "string" }, restart: { type: "string" }, "no-judge": { type: "boolean", default: false },
} });
const byId = new Map(scenarios.map(scenario => [scenario.id, scenario]));
const load = (file: string) => JSON.parse(readFileSync(file, "utf8")) as ResultFile;

async function pool<T>(items: T[], size: number, work: (item: T) => Promise<void>) {
  const queue = [...items];
  await Promise.all(Array.from({ length: Math.max(1, size) }, async () => { for (let item = queue.shift(); item !== undefined; item = queue.shift()) await work(item); }));
}
async function assess(trace: Trace) {
  const scenario = byId.get(trace.scenario)!;
  const assessed = {
    trace, metrics: measure(trace, scenario.startWithoutAsking),
    checks: [...universalChecks(trace, scenario.startWithoutAsking, scenario.reportsWithheld), ...scenario.checks(trace)],
  };
  if (values["no-judge"]) return { ...assessed, verdict: null };
  try {
    const verdict = await judge(scenario, trace);
    return { ...assessed, checks: [...assessed.checks, ...expectationChecks(scenario, verdict)], verdict };
  }
  catch (error) {
    const problem = (error as Error).message;
    return { ...assessed, checks: [...assessed.checks, { id: "judged", passed: false, detail: problem }], verdict: null, error: problem };
  }
}
function save(name: string, file: ResultFile) {
  mkdirSync(values.out, { recursive: true });
  writeFileSync(path.join(values.out, `${name}.json`), JSON.stringify(file, null, 2));
  writeFileSync(path.join(values.out, `${name}.md`), render([file]));
  writeFileSync(path.join(values.out, `${name}.transcripts.txt`), file.results.map(({ trace }) => `===== ${trace.scenario}\n${transcript(trace)}`).join("\n\n"));
}

async function run() {
  if (!(values.agent! in PROVIDERS)) throw new Error(`--agent must be one of ${Object.keys(PROVIDERS).join(", ")}`);
  const ids = values.only?.split(",");
  const unknown = ids?.filter(id => !byId.has(id)) ?? [];
  if (unknown.length) throw new Error(`Unknown scenario ${unknown.join(", ")}. Known: ${[...byId.keys()].join(", ")}`);
  const chosen = scenarios.filter(scenario => ids ? ids.includes(scenario.id) : !scenario.needsRestart);
  if (chosen.some(scenario => scenario.needsRestart) && (!values.restart || chosen.length > 1)) throw new Error("A restart scenario runs alone and needs --restart with the command that restarts the server");
  const file: ResultFile = {
    label: values.label, agent: values.agent, model: values.model ?? null, createdAt: new Date().toISOString(), results: [], failures: [],
    commit: values.commit ?? execFileSync("git", ["rev-parse", "--short", "HEAD"], { encoding: "utf8" }).trim(),
  };
  const board = new Board(values.url);
  await pool(chosen.flatMap(scenario => Array.from({ length: Number(values.repeat) }, () => scenario)), Number(values.parallel), async scenario => {
    console.log(`  ${scenario.id} started`);
    try {
      const result = await assess(await runScenario(board, scenario, { provider: values.agent as Provider, model: values.model, label: values.label, restart: values.restart }));
      file.results.push(result);
      const failed = result.checks.filter(check => !check.passed);
      console.log(`${failed.length ? "✗" : "✓"} ${scenario.id}${failed.map(check => `\n    ${check.id}: ${check.detail}`).join("")}`);
    } catch (error) {
      file.failures.push({ scenario: scenario.id, error: (error as Error).message });
      console.log(`! ${scenario.id} broke off: ${(error as Error).message}`);
    }
    save(`${values.label}-${values.agent}`, file);
  });
}
async function rescore(name: string) {
  const file = load(name);
  const results: ResultFile["results"] = [];
  await pool(file.results, 4, async result => { results.push(await assess(result.trace)); });
  save(`${file.label}-${file.agent}`, { ...file, results });
}
async function compareFiles(before: string, after: string) {
  const files = [load(before), load(after)];
  const comparisons: Comparison[] = [];
  const pairs = files[0]!.results.flatMap(({ trace }) => {
    const nth = files[0]!.results.filter(entry => entry.trace.scenario === trace.scenario).findIndex(entry => entry.trace === trace);
    const other = files[1]!.results.filter(entry => entry.trace.scenario === trace.scenario)[nth];
    return other ? [{ first: trace, second: other.trace }] : [];
  });
  if (!values["no-judge"]) await pool(pairs, 4, async ({ first, second }) => {
    comparisons.push({ scenario: first.scenario, ...await compare(byId.get(first.scenario)!, first, second) });
  });
  mkdirSync(values.out, { recursive: true });
  const target = path.join(values.out, `compare-${files[0]!.label}-${files[1]!.label}-${files[1]!.agent}.md`);
  writeFileSync(target, render(files, comparisons));
  console.log(readFileSync(target, "utf8").split("\n## ")[0]);
  console.log(`Full report: ${target}`);
}

const [command = "run", first, second] = positionals;
if (command === "run") await run();
else if (command === "rescore" && first) await rescore(first);
else if (command === "compare" && first && second) await compareFiles(first, second);
else throw new Error("Use: run | rescore <results.json> | compare <before.json> <after.json>");
