import { execFileSync } from "node:child_process";
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";
import assert from "node:assert/strict";
import { refineTestPlan, selectionDurations } from "./test-selection-plan.mjs";
import { activeNightlySuitesForEnv } from "./nightly-only-suites.mjs";
import { productInputs } from "../../.github/scripts/ci-inputs.mjs";
import { mergeDiff, queueDiff } from "../../.github/scripts/ci-diff.mjs";
import { selectProjects } from "./select-projects.mjs";
import { selectionEligibility } from "./selection-eligibility.mjs";

export { selectionEligibility };

function runnerInventory(group) {
  const args = group === "serialized" ? ["--mode", "serialized", "--shard-index", "0", "--shard-count", "1"]
    : ["--mode", "general", "--group", group,
      ...(group === "general-server-without-chat" ? ["--shard-index", "0", "--shard-count", "1"] : [])];
  const env = { ...process.env, GITHUB_WORKFLOW: "PR", PAPERCLIP_CI_FULL: "1" };
  delete env.PAPERCLIP_CI_TEST_SELECTION;
  return JSON.parse(execFileSync(process.execPath, ["scripts/run-vitest-stable.mjs", ...args, "--dry-run"],
    { env, encoding: "utf8", maxBuffer: 16 * 1024 * 1024 }));
}

export async function createTestSelection(plan, head, { runnerProfile = process.env.CI_RUNNER_PROFILE || "aws" } = {}) {
  const reason = selectionEligibility(plan);
  if (reason) throw new Error(reason);
  const groups = new Set();
  for (const job of ["general_tests", "verify_serialized_server"]) {
    if (plan.jobs[job].run) for (const entry of plan.jobs[job].matrix.include) groups.add(entry.group ?? "serialized");
  }
  const owners = {}, projects = new Set(), inventories = new Map();
  const inventoryFor = group => {
    if (!inventories.has(group)) inventories.set(group, runnerInventory(group));
    return inventories.get(group);
  };
  for (const group of groups) {
    const inventory = inventoryFor(group);
    if (group === "serialized" || group === "general-server-without-chat" || group === "general-chat") {
      owners[group] = { "@paperclipai/server": group === "serialized"
        ? inventory.selectedSerializedSuites
        : group === "general-chat"
          ? inventory.selectedChatSuites
          : inventory.selectedGeneralServerSuites };
      projects.add("@paperclipai/server");
    } else {
      owners[group] = Object.fromEntries(inventory.workspaceProjects.map((project) => [project, null]));
      for (const project of inventory.workspaceProjects) projects.add(project);
    }
  }
  const changed = productInputs(plan.changed);
  const graphs = await selectProjects({ projects: [...projects], changed });
  for (const graph of graphs) {
    const { project } = graph;
    console.log(`${project}: ${graph.selected.length}/${graph.inventory.length} files, ${graph.alwaysRun.length} retained conservatively, ${graph.seconds.toFixed(1)}s`);
    for (const owner of Object.values(owners)) if (owner[project] === null) owner[project] = graph.inventory;
  }
  const covered = new Set(graphs.flatMap((graph) => graph.coveredChanges));
  for (const file of changed) assert.ok(covered.has(file), `Change outside the resolved test graphs: ${file}`);
  const server = graphs.find((graph) => graph.project === "@paperclipai/server");
  if (server) {
    const general = inventoryFor("general-server-without-chat");
    const native = inventoryFor("general-server-native-runner");
    const chat = inventoryFor("general-chat");
    assert.deepEqual([...general.selectedGeneralServerSuites, ...general.selectedSerializedSuites,
      ...native.selectedGeneralServerSuites, ...chat.selectedChatSuites].sort(),
    server.inventory, "Server inventory must be completely covered by existing lane ownership");
  }
  const excludedSuites = activeNightlySuitesForEnv();
  return { ...refineTestPlan({ plan, head, owners, graphs, durations: selectionDurations(), excludedSuites, runnerProfile }), graphs };
}

// An unavailable graph cannot remove any lane or shard from the coarse task plan.
export function completeTestSelectionFallback(plan, error) {
  return { plan: { ...plan, testSelectionFallback: error.message } };
}

async function main() {
  const plan = JSON.parse(process.env.CI_PLAN || "null");
  const output = (key, value) => {
    if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `${key}=${value}\n`);
  };
  if (process.argv.includes("--eligible")) {
    const reason = selectionEligibility(plan);
    console.log(reason ?? "Source diff is eligible for graph selection");
    output("enabled", !reason);
    return;
  }
  const directory = ".ci-test-selection";
  mkdirSync(directory, { recursive: true });
  const git = (...args) => execFileSync("git", args, { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 }).trim();
  let result;
  try {
    const head = git("rev-parse", "HEAD");
    assert.equal(head, process.env.GITHUB_SHA, "Selection must describe the tested merge commit");
    assert.ok(plan.diff, "Missing trusted merge diff");
    let local;
    if (plan.diff.source === "git-queue-range") {
      assert.match(plan.diff.base ?? "", /^[a-f0-9]{40}$/, "Invalid queue base SHA");
      try {
        git("--no-replace-objects", "cat-file", "-e", `${plan.diff.base}^{tree}`);
      } catch {
        git("fetch", "--quiet", "--no-tags", "--filter=blob:none", "--depth=1", "origin", plan.diff.base);
      }
      local = queueDiff(plan.diff.base, head);
    } else {
      local = mergeDiff(head, plan.diff.prHead);
    }
    assert.deepEqual(local.diff, plan.diff, "Selection must use the trusted merge parents");
    assert.deepEqual(local.changed, [...new Set(plan.changed)].sort(), "Local diff disagrees with the trusted routing diff");
    assert.equal(git("status", "--porcelain", "--untracked-files=normal"), "", "Source inputs changed during dependency setup");
    process.env.NODE_ENV = "test";
    process.env.VITEST = "true";
    result = await createTestSelection(plan, head);
    writeFileSync(`${directory}/manifest.json`, JSON.stringify(result.manifest));
    writeFileSync(`${directory}/audit.json`, JSON.stringify(result.graphs, null, 2));
    output("selected", "true");
  } catch (error) {
    console.warn(`Using the complete task plan: ${error.message}`);
    result = completeTestSelectionFallback(plan, error);
    output("selected", "false");
  }
  writeFileSync(`${directory}/plan.json`, JSON.stringify(result.plan));
  if (process.env.GITHUB_STEP_SUMMARY) {
    const stats = result.plan.testSelection?.stats;
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, stats
      ? ["### Vitest test selection", "", "| Lane | Test files | Jobs |", "| --- | ---: | ---: |",
        ...stats.map((s) => `| ${s.group} | ${s.selected}/${s.total} | ${s.jobs}/${s.beforeJobs} |`), "",
        "Filesystem/process/opaque consumers are retained. Chat and native Runner lanes keep their existing ownership.", ""].join("\n")
      : `### Vitest test selection\n\nFull task plan: ${result.plan.testSelectionFallback}\n`);
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => { console.error(error); process.exitCode = 1; });
}
