import { existsSync } from "node:fs";
import { lstat, readdir } from "node:fs/promises";
import { posix, resolve } from "node:path";
import type { CommandManagedRuntimeRunner } from "@paperclipai/adapter-utils/command-managed-runtime";
import type { NativeRuntimeContextSnapshot } from "../../vendor/paperclip-runner/index.js";
import type { NativeRunTrace } from "./native-run-trace.js";
import { remoteStagingFailure } from "./remote-runner-disk-reserve.js";

type StageAsset = {
  sourcePath: string;
  targetPath: string;
  mode: number;
};

type LaunchAssetsInput = {
  scope?: "launch" | "recovery";
  root: string;
  transport: "ssh" | "sandbox";
  runner: CommandManagedRuntimeRunner;
  persistenceDirectories: readonly {
    name: string;
    location: "runner" | "filesystem";
    targetPath: string | null;
  }[];
  runtimeContext: {
    source: NativeRuntimeContextSnapshot;
    target: NativeRuntimeContextSnapshot;
    filesystemRoot: string;
  } | null;
  caBundleMapping: { sourcePath: string; targetPath: string } | null;
  stageFile: (input: StageAsset) => Promise<void>;
  stageDirectory: (input: StageAsset) => Promise<void>;
  isolatedCodexSkills?: { workspaceRoot: string };
  trace?: NativeRunTrace;
};

const SKILLS_TREE_VERIFY_CONCURRENCY = 16;
const RUNTIME_CONTEXT_STAGE_CONCURRENCY = 8;

function createConcurrencyLimiter(limit: number) {
  const maxActive = Math.max(1, limit);
  let active = 0;
  const waiters: Array<() => void> = [];
  return async <T>(work: () => Promise<T>): Promise<T> => {
    if (active >= maxActive) {
      await new Promise<void>((resolve) => {
        waiters.push(resolve);
      });
    }
    active += 1;
    try {
      return await work();
    } finally {
      active -= 1;
      const next = waiters.shift();
      if (next) next();
    }
  };
}

async function runWithConcurrency<T>(
  items: readonly T[],
  limit: number,
  worker: (item: T, index: number) => Promise<void>,
): Promise<void> {
  if (items.length === 0) return;
  const workerCount = Math.min(Math.max(1, limit), items.length);
  let nextIndex = 0;
  let firstError: unknown;
  let failed = false;
  const runWorker = async () => {
    while (!failed) {
      const current = nextIndex;
      if (current >= items.length) return;
      nextIndex = current + 1;
      try {
        await worker(items[current]!, current);
      } catch (error) {
        if (!failed) {
          failed = true;
          firstError = error;
        }
        return;
      }
    }
  };
  await Promise.allSettled(Array.from({ length: workerCount }, () => runWorker()));
  if (failed) throw firstError;
}

async function assertSelectedSkillsTree(root: string, names: string[]): Promise<void> {
  const nameSet = new Set(names);
  const ancestorDirs = new Set<string>();
  for (const name of names) {
    const segments = name.split("/");
    for (let length = 1; length < segments.length; length += 1) {
      ancestorDirs.add(segments.slice(0, length).join("/"));
    }
  }
  const found = new Set<string>();
  const reject = (): never => { throw new Error("runner_remote_codex_skills_invalid"); };
  const limit = createConcurrencyLimiter(SKILLS_TREE_VERIFY_CONCURRENCY);
  async function visit(relativePath: string, insideSkillName: string | null): Promise<void> {
    const path = relativePath ? resolve(root, relativePath) : root;
    const stat = await limit(() => lstat(path));
    if (stat.isSymbolicLink()) return reject();
    if (stat.isDirectory()) {
      let nextSkillName = insideSkillName;
      if (relativePath && insideSkillName === null) {
        if (nameSet.has(relativePath)) {
          nextSkillName = relativePath;
        } else if (!ancestorDirs.has(relativePath)) {
          return reject();
        }
      }
      const entries = await limit(() => readdir(path));
      const outcomes = await Promise.allSettled(
        entries.map((entry) => visit(relativePath ? `${relativePath}/${entry}` : entry, nextSkillName)),
      );
      for (const outcome of outcomes) {
        if (outcome.status === "rejected") throw outcome.reason;
      }
    } else {
      if (!stat.isFile() || (stat.mode & 0o222) !== 0 || insideSkillName === null) return reject();
      if (relativePath === `${insideSkillName}/SKILL.md`) found.add(insideSkillName);
    }
  }
  await visit("", null);
  if (found.size !== names.length) reject();
}

// Launch preparation owns this isolated directory and runs only after the old
// provider has stopped. Never follow a retained symlink while removing stale
// assignments; auth, config and provider conversation history are not touched.
const validateRemoteCodexHome = `
const fs = require("node:fs"), path = require("node:path");
const home = path.resolve(process.argv[1]), workspace = path.resolve(process.argv[2]);
const relative = path.relative(workspace, home);
if (!relative || relative === ".." || relative.startsWith(".." + path.sep) || path.isAbsolute(relative)) throw Error("unsafe_codex_home");
// The execution target authorizes the workspace anchor. Resolve only that
// anchor (which can have an OS alias), then refuse links below it.
let current = fs.realpathSync(workspace);
if (!fs.lstatSync(current).isDirectory()) throw Error("unsafe_workspace_root");
for (const segment of relative.split(path.sep)) {
  current = path.join(current, segment);
  if (!fs.lstatSync(current, { throwIfNoEntry: false })) fs.mkdirSync(current, { mode: 0o700 });
  const stat = fs.lstatSync(current);
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw Error("unsafe_codex_home");
}
for (const name of ["auth.json", "config.toml"]) {
  const file = fs.lstatSync(path.join(current, name), { throwIfNoEntry: false });
  if (file && (!file.isFile() || file.isSymbolicLink() || file.nlink > 1)) throw Error("unsafe_codex_launch_file");
}
`;

const clearRemoteCodexSkills = `${validateRemoteCodexHome}
const skills = path.join(current, "skills");
function unseal(directory) {
  const stat = fs.lstatSync(directory);
  if (stat.isSymbolicLink() || !stat.isDirectory()) throw Error("unsafe_skills_root");
  fs.chmodSync(directory, 0o700);
  for (const name of fs.readdirSync(directory)) {
    const child = path.join(directory, name), stat = fs.lstatSync(child);
    if (stat.isDirectory() && !stat.isSymbolicLink()) unseal(child);
  }
}
if (fs.lstatSync(skills, { throwIfNoEntry: false })) {
  unseal(skills);
  fs.rmSync(skills, { recursive: true });
}
// Native directory transfers omit the source root and may ignore its mapping
// mode. Create the private discovery root before their mkdir/extract step.
fs.mkdirSync(skills, { mode: 0o700 });
fs.chmodSync(skills, 0o700);
`;

const prepareRemoteCodexRecoveryHome = `${validateRemoteCodexHome}
if (process.argv[3] === "remove-auth") fs.rmSync(path.join(current, "auth.json"), { force: true });
const skills = path.join(current, "skills");
const skillsStat = fs.lstatSync(skills, { throwIfNoEntry: false });
if (skillsStat && (skillsStat.isSymbolicLink() || !skillsStat.isDirectory())) throw Error("unsafe_skills_root");
process.stdout.write(skillsStat ? "skills_present\\n" : "skills_absent\\n");
`;

export async function stageRemoteLaunchAssets(input: LaunchAssetsInput): Promise<void> {
  const measure = async (name: string, operation: () => Promise<void>) =>
    input.trace ? input.trace.measure(name, operation) : operation();
  const materializeLaunchState = () => measure("harness_state.launch_material", async () => {
    for (const directory of input.persistenceDirectories) {
      if (directory.location !== "filesystem") continue;
      const targetPath = directory.targetPath;
      if (!targetPath) throw new Error("runner_harness_state_mismatch: bootstrap_target_unavailable");
      const escapedTarget = targetPath.replaceAll("'", "'\\''");
      const created = await input.runner.execute({
        command: "sh",
        args: ["-c", `umask 077; install -d -m 0700 '${escapedTarget}'`],
        bypassSession: true,
        timeoutMs: 10_000,
      });
      if (created.exitCode !== 0 || created.timedOut) {
        throw remoteStagingFailure("runner_remote_directory_staging_failed", created);
      }
      if (directory.name !== "codex-home") continue;
      const localDirectory = resolve(input.root, directory.name);
      for (const name of input.scope === "recovery" ? ["config.toml", "auth.json"] : ["auth.json", "config.toml"]) {
        const sourcePath = resolve(localDirectory, name);
        if (input.scope === "recovery" && name === "config.toml" && !existsSync(sourcePath)) throw new Error("runner_remote_codex_recovery_config_missing");
        if (!existsSync(sourcePath)) continue;
        await input.stageFile({ sourcePath, targetPath: posix.join(targetPath, name), mode: 0o600 });
      }
    }
  });
  if (input.scope === "recovery") {
    const home = input.persistenceDirectories.find(directory => directory.name === "codex-home" && directory.location === "filesystem");
    if (!home?.targetPath || !input.isolatedCodexSkills) throw new Error("runner_remote_codex_credentials_path_invalid");
    const validated = await input.runner.execute({
      command: "node",
      args: ["-e", prepareRemoteCodexRecoveryHome, home.targetPath, input.isolatedCodexSkills.workspaceRoot,
        existsSync(resolve(input.root, "codex-home", "auth.json")) ? "keep-auth" : "remove-auth"],
      bypassSession: true,
      timeoutMs: 10_000,
    });
    if (validated.exitCode !== 0 || validated.timedOut) throw new Error("runner_remote_codex_credentials_path_invalid");
    await materializeLaunchState();
    const localSkillsPath = resolve(input.root, "codex-home", "skills");
    if (validated.stdout.trim() === "skills_absent") {
      if (existsSync(localSkillsPath)) {
        if (input.runtimeContext) {
          await measure("stage.asset.codex_skills.verify", () =>
            assertSelectedSkillsTree(
              localSkillsPath,
              input.runtimeContext!.source.skills.map(skill => skill.runtimeName),
            ),
          );
        }
        await measure("stage.asset.codex_skills", async () => {
          const cleared = await input.runner.execute({
            command: "node",
            args: ["-e", clearRemoteCodexSkills, home.targetPath!, input.isolatedCodexSkills!.workspaceRoot],
            bypassSession: true,
            timeoutMs: 10_000,
          });
          if (cleared.exitCode !== 0 || cleared.timedOut) throw new Error("runner_remote_codex_skills_reset_failed");
          await input.stageDirectory({
            sourcePath: localSkillsPath,
            targetPath: posix.join(home.targetPath!, "skills"),
            mode: 0o555,
          });
        });
      } else if (input.runtimeContext && input.runtimeContext.source.skills.length > 0) {
        const sourceSkills = input.runtimeContext.source.skills;
        const seenNames = new Set<string>();
        for (const skill of sourceSkills) {
          if (!/^[A-Za-z0-9._-]+$/.test(skill.runtimeName) || skill.runtimeName === "." || skill.runtimeName === ".." || seenNames.has(skill.runtimeName)) {
            throw new Error("runner_remote_codex_skills_invalid");
          }
          seenNames.add(skill.runtimeName);
        }
        const allowRecoveryConcurrent =
          input.transport === "sandbox" && input.runner.allowConcurrentSyncOperations === true;
        await measure("stage.asset.codex_skills", async () => {
          const cleared = await input.runner.execute({
            command: "node",
            args: ["-e", clearRemoteCodexSkills, home.targetPath!, input.isolatedCodexSkills!.workspaceRoot],
            bypassSession: true,
            timeoutMs: 10_000,
          });
          if (cleared.exitCode !== 0 || cleared.timedOut) throw new Error("runner_remote_codex_skills_reset_failed");
          const stageSkill = async (skill: (typeof sourceSkills)[number]) => {
            await input.stageDirectory({
              sourcePath: skill.bundle.rootPath,
              targetPath: posix.join(home.targetPath!, "skills", skill.runtimeName),
              mode: 0o555,
            });
          };
          if (allowRecoveryConcurrent) {
            await runWithConcurrency(sourceSkills, RUNTIME_CONTEXT_STAGE_CONCURRENCY, stageSkill);
          } else {
            for (const skill of sourceSkills) await stageSkill(skill);
          }
        });
      }
    }
    return;
  }
  const allowConcurrent =
    input.transport === "sandbox" && input.runner.allowConcurrentSyncOperations === true;
  const stageRuntimeContext = async () => {
    const context = input.runtimeContext;
    if (!context) return;
    await measure("stage.asset.runtime_context", async () => {
      await input.stageDirectory({
        sourcePath: context.source.instructions.bundle.rootPath,
        targetPath: context.target.instructions.bundle.rootPath,
        mode: 0o555,
      });
      if (allowConcurrent) {
        await runWithConcurrency(
          context.source.skills,
          RUNTIME_CONTEXT_STAGE_CONCURRENCY,
          async (skill, index) => {
            await input.stageDirectory({
              sourcePath: skill.bundle.rootPath,
              targetPath: context.target.skills[index]!.bundle.rootPath,
              mode: 0o555,
            });
          },
        );
      } else {
        for (let index = 0; index < context.source.skills.length; index += 1) {
          await input.stageDirectory({
            sourcePath: context.source.skills[index]!.bundle.rootPath,
            targetPath: context.target.skills[index]!.bundle.rootPath,
            mode: 0o555,
          });
        }
      }
      await input.stageFile({
        sourcePath: resolve(input.root, "runtime-context.json"),
        targetPath: posix.join(context.filesystemRoot, "runtime-context.json"),
        mode: 0o600,
      });
    });
  };
  const codexSkillsContext = (() => {
    if (!input.isolatedCodexSkills) return null;
    const directory = input.persistenceDirectories.find(entry => entry.name === "codex-home" && entry.location === "filesystem");
    if (!directory?.targetPath) throw new Error("runner_harness_state_mismatch: bootstrap_target_unavailable");
    return {
      targetPath: directory.targetPath,
      sourcePath: resolve(input.root, "codex-home", "skills"),
      workspaceRoot: input.isolatedCodexSkills.workspaceRoot,
    };
  })();
  const verifyCodexSkills = async () => {
    if (!codexSkillsContext) return;
    await measure("stage.asset.codex_skills.verify", () =>
      assertSelectedSkillsTree(
        codexSkillsContext.sourcePath,
        input.runtimeContext?.source.skills.map(skill => skill.runtimeName) ?? [],
      ));
  };
  const clearCodexSkills = async () => {
    if (!codexSkillsContext) return;
    const cleared = await input.runner.execute({
      command: "node",
      args: ["-e", clearRemoteCodexSkills, codexSkillsContext.targetPath, codexSkillsContext.workspaceRoot],
      bypassSession: true,
      timeoutMs: 10_000,
    });
    if (cleared.exitCode !== 0 || cleared.timedOut) throw new Error("runner_remote_codex_skills_reset_failed");
  };
  const uploadCodexSkills = async () => {
    if (!codexSkillsContext) return;
    // Match prepareIsolatedCodexHome: the discovery root is private/writable
    // for Codex's own built-ins; each selected package remains sealed.
    await input.stageDirectory({
      sourcePath: codexSkillsContext.sourcePath,
      targetPath: posix.join(codexSkillsContext.targetPath, "skills"),
      mode: 0o700,
    });
  };
  await verifyCodexSkills();
  if (allowConcurrent) {
    const stageCodexHome = async () => {
      if (!codexSkillsContext) {
        await materializeLaunchState();
        return;
      }
      await clearCodexSkills();
      const nestedOutcomes = await Promise.allSettled([
        materializeLaunchState(),
        measure("stage.asset.codex_skills", () => uploadCodexSkills()),
      ]);
      for (const outcome of nestedOutcomes) {
        if (outcome.status === "rejected") throw outcome.reason;
      }
    };
    const outcomes = await Promise.allSettled([stageCodexHome(), stageRuntimeContext()]);
    for (const outcome of outcomes) {
      if (outcome.status === "rejected") throw outcome.reason;
    }
  } else {
    if (codexSkillsContext) {
      await measure("stage.asset.codex_skills", async () => {
        await clearCodexSkills();
        await uploadCodexSkills();
      });
    }
    await materializeLaunchState();
    await stageRuntimeContext();
  }
  if (input.caBundleMapping) {
    const mapping = input.caBundleMapping;
    await measure("stage.asset.ca_bundle", () => input.stageFile({ ...mapping, mode: 0o600 }));
  }
}
