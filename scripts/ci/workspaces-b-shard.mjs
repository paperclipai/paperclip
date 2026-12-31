import { existsSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

// Duration-weighted project + `@paperclipai/adapter-utils` file sharding for
// `general-workspaces-b`. `@paperclipai/adapter-utils` (~1,718s summed file CPU
// across 127 suites on 8-core CI runners, run 52430407984) outweighs the other
// 17 workspace projects combined (~242s). Sharding only by whole project pinned
// all of `adapter-utils` onto `workspaces-b (1/2)` (~6.5–7.2m) while `(2/2)`
// finished in ~2.0m. Partitioning both the sibling projects and the
// `adapter-utils` test files across shards balances the 2-shard lane evenly
// while isolating `adapter-utils` `--exclude` arguments from sibling projects.
export const ADAPTER_UTILS_PROJECT = "@paperclipai/adapter-utils";
export const DEFAULT_WORKSPACE_PROJECT_WEIGHT_MS = 10_000;
export const DEFAULT_ADAPTER_UTILS_FILE_WEIGHT_MS = 2_000;

const defaultRepoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

export const WORKSPACES_B_PROJECT_DURATIONS_MS = Object.freeze({
  "@paperclipai/adapter-utils": 1_717_800,
  "@paperclipai/plugin-daytona": 82_300,
  "@paperclipai/adapter-claude-local": 59_100,
  "@paperclipai/adapter-codex-local": 51_700,
  "@paperclipai/shared": 14_200,
  "@paperclipai/hermes-paperclip-adapter": 9_900,
  "@paperclipai/adapter-grok-local": 8_300,
  "@paperclipai/skills-catalog": 8_200,
  "@paperclipai/adapter-gemini-local": 4_000,
  "@paperclipai/adapter-opencode-local": 1_200,
  "@paperclipai/plugin-sdk": 1_000,
  "@paperclipai/adapter-cursor-local": 900,
  "@paperclipai/adapter-pi-local": 300,
  "@paperclipai/adapter-kimi-local": 300,
  "@paperclipai/routines-catalog": 200,
  "@paperclipai/adapter-cursor-cloud": 100,
  "@paperclipai/adapter-openclaw-gateway": 100,
  "@paperclipai/create-paperclip-plugin": 100,
});

export const ADAPTER_UTILS_FILE_DURATIONS_MS = Object.freeze({
  "packages/adapter-utils/src/restore-after-failure.test.ts": 135_500,
  "packages/adapter-utils/src/restored-repositories.test.ts": 123_600,
  "packages/adapter-utils/src/restored-repositories-limits.test.ts": 123_600,
  "packages/adapter-utils/src/restored-repositories.random.test.ts": 115_000,
  "packages/adapter-utils/src/restored-repositories.random.small.test.ts": 105_700,
  "packages/adapter-utils/src/restored-repositories.random.only-changed.test.ts": 105_000,
  "packages/adapter-utils/src/restored-repositories.random.only-changed.small.test.ts": 96_200,
  "packages/adapter-utils/src/restored-repositories.random.without-baseline.test.ts": 94_000,
  "packages/adapter-utils/src/restored-repositories.random.without-baseline.small.test.ts": 85_500,
  "packages/adapter-utils/src/server-git-network.test.ts": 74_900,
  "packages/adapter-utils/src/execution-target-stdin-race.test.ts": 74_900,
  "packages/adapter-utils/src/server-git-replace.test.ts": 66_800,
  "packages/adapter-utils/src/ssh-fixture.test.ts": 51_900,
  "packages/adapter-utils/src/sandbox-managed-runtime.test.ts": 49_800,
  "packages/adapter-utils/src/acpx-engine/execute.test.ts": 44_200,
  "packages/adapter-utils/src/server-git.test.ts": 36_400,
  "packages/adapter-utils/src/execution-target-sandbox.test.ts": 36_300,
  "packages/adapter-utils/src/read-only-folders.test.ts": 35_900,
  "packages/adapter-utils/src/ssh-export.test.ts": 33_100,
  "packages/adapter-utils/src/github-launcher.test.ts": 30_700,
  "packages/adapter-utils/src/git-workspace-sync.test.ts": 26_800,
  "packages/adapter-utils/src/workspace-checkpoint.test.ts": 24_400,
  "packages/adapter-utils/src/acpx-engine/operator-stop.test.ts": 22_300,
  "packages/adapter-utils/src/workspace-seed-reuse.test.ts": 14_600,
  "packages/adapter-utils/src/sandbox-callback-bridge.test.ts": 13_800,
  "packages/adapter-utils/src/acpx-engine/spawn-smoke.test.ts": 8_400,
  "packages/adapter-utils/src/ssh-export-stream.test.ts": 7_500,
  "packages/adapter-utils/src/server-utils.test.ts": 7_000,
  "packages/adapter-utils/src/acpx-engine/filesystem-protocol.test.ts": 6_700,
});

function positiveWeight(map, key, fallback) {
  const value = map?.[key];
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : fallback;
}

export function discoverAdapterUtilsTestFiles(repoRoot = defaultRepoRoot) {
  const srcRoot = path.join(repoRoot, "packages", "adapter-utils", "src");
  if (!existsSync(srcRoot)) return [];
  const discovered = [];
  const walkDir = (dir) => {
    for (const entry of readdirSync(dir)) {
      const abs = path.join(dir, entry);
      const stats = statSync(abs);
      if (stats.isDirectory()) {
        walkDir(abs);
      } else if (stats.isFile() && /\.test\.(?:[cm]?[jt]sx?)$/.test(entry)) {
        discovered.push(path.relative(repoRoot, abs).split(path.sep).join("/"));
      }
    }
  };
  walkDir(srcRoot);
  return discovered.sort((a, b) => a.localeCompare(b));
}

export function partitionWorkspaceProjects(
  projects,
  shardCount,
  weights = WORKSPACES_B_PROJECT_DURATIONS_MS,
) {
  if (!Number.isInteger(shardCount) || shardCount < 1) {
    throw new Error(`shardCount must be a positive integer. Received "${shardCount}".`);
  }
  const shards = Array.from({ length: shardCount }, (_, index) => ({
    index,
    projects: [],
    totalWeight: 0,
  }));
  const weighted = projects
    .map((project, order) => ({
      project,
      order,
      weight: positiveWeight(weights, project, DEFAULT_WORKSPACE_PROJECT_WEIGHT_MS),
    }))
    .sort((a, b) => b.weight - a.weight || a.project.localeCompare(b.project));

  for (const item of weighted) {
    let target = shards[0];
    for (let i = 1; i < shards.length; i += 1) {
      const candidate = shards[i];
      if (
        candidate.totalWeight < target.totalWeight ||
        (candidate.totalWeight === target.totalWeight && candidate.projects.length < target.projects.length)
      ) {
        target = candidate;
      }
    }
    target.projects.push(item);
    target.totalWeight += item.weight;
  }

  return shards.map((shard) => ({
    index: shard.index,
    projects: shard.projects.sort((a, b) => a.order - b.order).map((item) => item.project),
    totalWeight: shard.totalWeight,
  }));
}

export function selectWorkspaceProjectsShard(
  projects,
  shardIndex,
  shardCount,
  weights = WORKSPACES_B_PROJECT_DURATIONS_MS,
) {
  if (shardCount === null || shardCount === undefined || shardCount <= 1) {
    return [...projects];
  }
  if (!Number.isInteger(shardIndex) || shardIndex < 0 || shardIndex >= shardCount) {
    throw new Error(`shardIndex must be in [0, ${shardCount}). Received "${shardIndex}".`);
  }
  return partitionWorkspaceProjects(projects, shardCount, weights)[shardIndex].projects;
}

export function planWorkspacesBShards(
  projects,
  shardCount,
  {
    repoRoot = defaultRepoRoot,
    adapterUtilsFiles,
    projectWeights = WORKSPACES_B_PROJECT_DURATIONS_MS,
    fileWeights = ADAPTER_UTILS_FILE_DURATIONS_MS,
  } = {},
) {
  if (!Number.isInteger(shardCount) || shardCount < 1) {
    throw new Error(`shardCount must be a positive integer. Received "${shardCount}".`);
  }
  const hasAdapterUtils = projects.includes(ADAPTER_UTILS_PROJECT);
  const nonAdapterProjects = projects.filter((project) => project !== ADAPTER_UTILS_PROJECT);
  const allAdapterFiles = hasAdapterUtils
    ? [...(adapterUtilsFiles ?? discoverAdapterUtilsTestFiles(repoRoot))].sort((a, b) => a.localeCompare(b))
    : [];

  if (shardCount === 1) {
    const totalWeight =
      nonAdapterProjects.reduce((sum, p) => sum + positiveWeight(projectWeights, p, DEFAULT_WORKSPACE_PROJECT_WEIGHT_MS), 0) +
      allAdapterFiles.reduce((sum, f) => sum + positiveWeight(fileWeights, f, DEFAULT_ADAPTER_UTILS_FILE_WEIGHT_MS), 0);
    return [{
      index: 0,
      projects: [...projects],
      otherProjects: nonAdapterProjects,
      adapterUtilsFiles: allAdapterFiles,
      totalWeight,
      runs: projects.length > 0 ? [{ projects: [...projects], excludedFiles: [] }] : [],
    }];
  }

  const projectOrder = new Map(projects.map((project, order) => [project, order]));
  const shards = Array.from({ length: shardCount }, (_, index) => ({
    index,
    otherProjects: [],
    adapterUtilsFiles: [],
    totalWeight: 0,
  }));

  const pickShard = () => {
    let target = shards[0];
    for (let i = 1; i < shards.length; i += 1) {
      const candidate = shards[i];
      const targetCount = target.otherProjects.length + target.adapterUtilsFiles.length;
      const candidateCount = candidate.otherProjects.length + candidate.adapterUtilsFiles.length;
      if (
        candidate.totalWeight < target.totalWeight ||
        (candidate.totalWeight === target.totalWeight && candidateCount < targetCount)
      ) {
        target = candidate;
      }
    }
    return target;
  };

  const weightedProjects = nonAdapterProjects
    .map((project) => ({
      project,
      weight: positiveWeight(projectWeights, project, DEFAULT_WORKSPACE_PROJECT_WEIGHT_MS),
    }))
    .sort((a, b) => b.weight - a.weight || a.project.localeCompare(b.project));

  for (const item of weightedProjects) {
    const target = pickShard();
    target.otherProjects.push(item.project);
    target.totalWeight += item.weight;
  }

  const weightedFiles = allAdapterFiles
    .map((file) => ({
      file,
      weight: positiveWeight(fileWeights, file, DEFAULT_ADAPTER_UTILS_FILE_WEIGHT_MS),
    }))
    .sort((a, b) => b.weight - a.weight || a.file.localeCompare(b.file));

  for (const item of weightedFiles) {
    const target = pickShard();
    target.adapterUtilsFiles.push(item.file);
    target.totalWeight += item.weight;
  }

  return shards.map((shard) => {
    const otherProjects = shard.otherProjects.sort((a, b) => projectOrder.get(a) - projectOrder.get(b));
    const adapterFiles = shard.adapterUtilsFiles.sort((a, b) => a.localeCompare(b));
    const assignedSet = new Set(adapterFiles);
    const excludedAdapterRelPaths = adapterFiles.length > 0
      ? allAdapterFiles
          .filter((file) => !assignedSet.has(file))
          .map((file) => file.replace(/^packages\/adapter-utils\//, ""))
      : [];
    const activeProjects = [
      ...(adapterFiles.length > 0 ? [ADAPTER_UTILS_PROJECT] : []),
      ...otherProjects,
    ].sort((a, b) => projectOrder.get(a) - projectOrder.get(b));

    const runs = [];
    if (adapterFiles.length > 0 && excludedAdapterRelPaths.length === 0) {
      runs.push({ projects: activeProjects, excludedFiles: [] });
    } else {
      if (adapterFiles.length > 0) {
        runs.push({ projects: [ADAPTER_UTILS_PROJECT], excludedFiles: excludedAdapterRelPaths });
      }
      if (otherProjects.length > 0) {
        runs.push({ projects: otherProjects, excludedFiles: [] });
      }
    }

    return {
      index: shard.index,
      projects: activeProjects,
      otherProjects,
      adapterUtilsFiles: adapterFiles,
      totalWeight: shard.totalWeight,
      runs,
    };
  });
}

export function selectWorkspacesBShardPlan(
  projects,
  shardIndex,
  shardCount,
  repoRoot = defaultRepoRoot,
) {
  if (shardCount === null || shardCount === undefined || shardCount <= 1) {
    return planWorkspacesBShards(projects, 1, { repoRoot })[0];
  }
  if (!Number.isInteger(shardIndex) || shardIndex < 0 || shardIndex >= shardCount) {
    throw new Error(`shardIndex must be in [0, ${shardCount}). Received "${shardIndex}".`);
  }
  return planWorkspacesBShards(projects, shardCount, { repoRoot })[shardIndex];
}
