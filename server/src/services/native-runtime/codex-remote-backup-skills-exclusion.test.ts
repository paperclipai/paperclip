import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { promisify } from "node:util";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { NativeExecutionInput } from "../../vendor/paperclip-runner/index.js";
import { nativeSha256 } from "./canonical.js";
import {
  buildNativeHarnessBackupManifestStreamed,
  remoteHarnessBackupExcludeEntries,
  resolveNativeHarnessPersistenceProfile,
  syncRemoteRunnerDirectoryOut,
} from "./native-session-executor.js";

const execFileAsync = promisify(execFile);
const tempDirs: string[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

function createCodexExecutionFixture(cwd: string): NativeExecutionInput {
  return {
    schema: "paperclip.native-execution-input.v5",
    binding: {
      companyId: "10000000-0000-4000-8000-000000000001",
      runId: "40000000-0000-4000-8000-000000000004",
      issueId: "20000000-0000-4000-8000-000000000002",
      agentId: "30000000-0000-4000-8000-000000000003",
      executionWorkspaceId: "90000000-0000-4000-8000-000000000009",
    },
    workspace: { cwd },
    provider: { kind: "codex", model: "gpt-5.4" },
    session: {
      driverKind: "codex_app_server",
      normalizedSessionId: "60000000-0000-4000-8000-000000000006",
      lifecyclePolicy: { mode: "warm", idleTimeoutMs: 60_000 },
    },
  } as unknown as NativeExecutionInput;
}

function createLocalCommandRunner() {
  return {
    execute: async (input: { command: string; args?: string[] }) => {
      try {
        const { stdout, stderr } = await execFileAsync(input.command, input.args ?? [], {
          maxBuffer: 16 * 1024 * 1024,
        });
        return { exitCode: 0, stdout, stderr, timedOut: false };
      } catch (error) {
        const err = error as { code?: number; stdout?: string; stderr?: string };
        return {
          exitCode: typeof err.code === "number" ? err.code : 1,
          stdout: err.stdout ?? "",
          stderr: err.stderr ?? String(error),
          timedOut: false,
        };
      }
    },
    syncOut: async (batches: Array<{ files: Array<{ sourcePath: string; targetPath: string }> }>) => {
      for (const batch of batches) {
        for (const file of batch.files) {
          await cp(file.sourcePath, file.targetPath, { recursive: true });
        }
      }
    },
  };
}

describe("remoteHarnessBackupExcludeEntries", () => {
  it("excludes top-level skills from remote codex-home backups without changing the local WEB persistence profile digest", () => {
    const execution = createCodexExecutionFixture("/tmp/codex-profile");
    const profile = resolveNativeHarnessPersistenceProfile(execution);
    const codexDir = profile.directories.find((dir) => dir.name === "codex-home");
    const runnerDir = profile.directories.find((dir) => dir.name === "runner");
    expect(codexDir).toBeDefined();
    expect(runnerDir).toBeDefined();

    // Local Railway-volume WEB evidence profile digest must remain unchanged.
    expect(nativeSha256(profile.directories)).toBe(
      "e5248e68685fb06ae32336d9517d7054e8aff785bdfb220b4481823a82ff8e78",
    );
    expect(codexDir!.excludeEntries).not.toContain("skills");

    // Remote sandbox backup adds "skills" to codex-home and leaves non-codex-home directories untouched.
    const remoteExclusions = remoteHarnessBackupExcludeEntries(codexDir!);
    expect(remoteExclusions).toContain("skills");
    expect(remoteExclusions.slice(0, -1)).toEqual(codexDir!.excludeEntries);
    expect(remoteHarnessBackupExcludeEntries(runnerDir!)).toEqual(runnerDir!.excludeEntries);
  });

  it("excludes codex-home/skills during syncRemoteRunnerDirectoryOut and backup manifest hashing while preserving session state", async () => {
    const root = await mkdtemp(join(tmpdir(), "paperclip-codex-backup-skills-"));
    tempDirs.push(root);

    const remoteRoot = join(root, "remote");
    const remoteRunnerDir = join(remoteRoot, "runner");
    const remoteCodexHome = join(remoteRoot, "codex-home");
    await mkdir(remoteRunnerDir, { recursive: true });
    await writeFile(join(remoteRunnerDir, "state.json"), JSON.stringify({ lifecycle: "suspended" }), "utf8");

    // Seed realistic Codex session state under codex-home.
    await mkdir(join(remoteCodexHome, "sessions", "2026", "12", "15"), { recursive: true });
    await writeFile(join(remoteCodexHome, "sessions", "2026", "12", "15", "rollout-1.jsonl"), '{"type":"turn","ok":true}\n', "utf8");
    await writeFile(join(remoteCodexHome, "history.jsonl"), '{"prompt":"hello"}\n', "utf8");
    await writeFile(join(remoteCodexHome, "auth.json"), '{"token":"secret-do-not-backup"}\n', "utf8");

    // Seed 5 multi-file skills (~200 KB across 20 files) to verify skills exclusion deterministically and quickly.
    const skillPayload = "x".repeat(10_240);
    for (let s = 0; s < 5; s += 1) {
      const skillDir = join(remoteCodexHome, "skills", `skill-${String(s).padStart(2, "0")}`);
      await mkdir(join(skillDir, "references"), { recursive: true });
      await writeFile(join(skillDir, "SKILL.md"), `# Skill ${s}\n${skillPayload}`, "utf8");
      for (let f = 0; f < 3; f += 1) {
        await writeFile(join(skillDir, "references", `doc-${f}.md`), skillPayload, "utf8");
      }
    }

    const execution = createCodexExecutionFixture(root);
    const profile = resolveNativeHarnessPersistenceProfile(execution);
    const codexDir = profile.directories.find((dir) => dir.name === "codex-home")!;
    const runner = createLocalCommandRunner();

    // Baseline: old `codexDir.excludeEntries` (includes all 25 skills).
    const baselineBackup = join(root, "backup-baseline");
    await cp(remoteRunnerDir, join(baselineBackup, "runner"), { recursive: true });
    const baselineStart = performance.now();
    await syncRemoteRunnerDirectoryOut({
      runner: runner as never,
      sourcePath: remoteCodexHome,
      targetPath: join(baselineBackup, "codex-home"),
      mode: 0o700,
      excludeEntries: codexDir.excludeEntries,
    });
    const baselineManifest = await buildNativeHarnessBackupManifestStreamed({
      backupRoot: baselineBackup,
      execution,
      runnerInstanceId: "runner-codex-bench",
      providerSessionIdentity: { providerSessionId: "thread-1" },
      sourceProviderLeaseId: "lease-1",
    });
    const baselineMs = performance.now() - baselineStart;
    const baselineCodexBytes = baselineManifest.directories.find((d) => d.name === "codex-home")!.bytes;

    // Optimized: `remoteHarnessBackupExcludeEntries(codexDir)` excludes `codex-home/skills`.
    const optimizedBackup = join(root, "backup-optimized");
    await cp(remoteRunnerDir, join(optimizedBackup, "runner"), { recursive: true });
    const optimizedStart = performance.now();
    await syncRemoteRunnerDirectoryOut({
      runner: runner as never,
      sourcePath: remoteCodexHome,
      targetPath: join(optimizedBackup, "codex-home"),
      mode: 0o700,
      excludeEntries: remoteHarnessBackupExcludeEntries(codexDir),
    });
    const optimizedManifest = await buildNativeHarnessBackupManifestStreamed({
      backupRoot: optimizedBackup,
      execution,
      runnerInstanceId: "runner-codex-bench",
      providerSessionIdentity: { providerSessionId: "thread-1" },
      sourceProviderLeaseId: "lease-1",
    });
    const optimizedMs = performance.now() - optimizedStart;
    const optimizedCodexBytes = optimizedManifest.directories.find((d) => d.name === "codex-home")!.bytes;

    expect(existsSync(join(baselineBackup, "codex-home", "skills"))).toBe(true);
    expect(existsSync(join(optimizedBackup, "codex-home", "skills"))).toBe(false);
    expect(existsSync(join(optimizedBackup, "codex-home", "auth.json"))).toBe(false);
    expect(await readFile(join(optimizedBackup, "codex-home", "sessions", "2026", "12", "15", "rollout-1.jsonl"), "utf8")).toBe(
      '{"type":"turn","ok":true}\n',
    );
    expect(await readFile(join(optimizedBackup, "codex-home", "history.jsonl"), "utf8")).toBe(
      '{"prompt":"hello"}\n',
    );

    // Expect >99% reduction in codex-home backup bytes (~200KB skills -> <1KB session state).
    expect(baselineCodexBytes).toBeGreaterThan(200_000);
    expect(optimizedCodexBytes).toBeLessThan(1_000);
    expect(baselineMs).toBeGreaterThanOrEqual(0);
    expect(optimizedMs).toBeGreaterThanOrEqual(0);
  });

  it("passes skills in providerExclude during disk-full fallback syncOut", async () => {
    const root = await mkdtemp(join(tmpdir(), "paperclip-codex-backup-enospc-"));
    tempDirs.push(root);
    const targetPath = join(root, "backup", "codex-home");
    const execution = createCodexExecutionFixture(root);
    const codexDir = resolveNativeHarnessPersistenceProfile(execution).directories.find((d) => d.name === "codex-home")!;

    const syncOut = vi.fn(async () => {
      await mkdir(targetPath, { recursive: true });
    });
    const execute = vi.fn(async (input: { command: string; args?: string[] }) => {
      if (input.command === "test") return { exitCode: 0, stdout: "", stderr: "", timedOut: false };
      if (input.args?.some((arg) => arg.includes("tar "))) {
        return { exitCode: 2, stdout: "", stderr: "tar: No space left on device", timedOut: false };
      }
      return { exitCode: 0, stdout: "", stderr: "", timedOut: false };
    });

    await syncRemoteRunnerDirectoryOut({
      runner: { execute, syncOut } as never,
      sourcePath: "/remote/codex-home",
      targetPath,
      mode: 0o700,
      excludeEntries: remoteHarnessBackupExcludeEntries(codexDir),
    });

    expect(syncOut).toHaveBeenCalledOnce();
    const syncOutCall = syncOut.mock.calls[0] as unknown as [Array<{ files: Array<{ exclude?: string[] }> }>];
    expect(syncOutCall[0][0]!.files[0]!.exclude).toContain("skills");
  });
});
