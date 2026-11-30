import { afterEach, expect, it, vi } from "vitest";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { JourneyContext, JourneyEvidence, TargetSession } from "./types.js";
import { repositoryContinuationSource } from "./repository-continuation-contract.js";

const mocks = vi.hoisted(() => ({ create: vi.fn() }));
vi.mock("../user-actions.js", async original => ({
  ...await original<typeof import("../user-actions.js")>(), createTaskThroughUi: mocks.create,
}));
import { runRepositoryContinuation } from "./repository-continuation-flow.js";

const directories: string[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  vi.resetAllMocks();
  for (const directory of directories.splice(0)) await rm(directory, { recursive: true, force: true });
});

async function fixture(options: { exhausted?: boolean; neverCompletes?: boolean; lateRetry?: boolean; succeeds?: boolean } = {}) {
  let now = Date.now();
  vi.spyOn(Date, "now").mockImplementation(() => now);
  const realTimeout = globalThis.setTimeout;
  vi.spyOn(globalThis, "setTimeout").mockImplementation(((callback: (...args: unknown[]) => void, delay?: number, ...args: unknown[]) =>
    realTimeout(() => {
      if (delay === 1000) now += 1000;
      callback(...args);
    }, delay === 1000 ? 0 : delay)) as typeof setTimeout);
  const directory = await mkdtemp(path.join(os.tmpdir(), "repository-recovery-"));
  directories.push(directory);
  const deadlineAt = Date.now() + 5_000;
  const run = { id: "run", companyId: "company", agentId: "agent", nativeIssueId: "task", runtimeMode: "native",
    finishedAt: new Date(Date.now() - 1_000).toISOString(), status: "failed", nativePhase: "retryable_failure", errorCode: "native_session_interrupted",
    contextSnapshot: { issueId: "task", paperclipEnvironment: { id: "environment" } },
    runnerProfileJson: { nativeExecutionInput: { provider: { kind: "opencode", model: "model" } } },
    execution: { phase: "retry_scheduled", cause: "native_session_interrupted", attempt: options.exhausted ? 3 : 1,
      maxAttempts: 3, recoveryOwner: "agent", retryAt: new Date(Date.now() + (options.lateRetry ? 6_000 : 1_000)).toISOString() } };
  let observations = 0;
  const get = vi.fn(async (route: string) => {
    if (route === "/api/projects/project") return { companyId: "company", workspaces: [{ id: "primary", isPrimary: true,
      repoUrl: repositoryContinuationSource.url, repoRef: repositoryContinuationSource.commit }] };
    if (route === "/api/issues/task") {
      observations += 1;
      return { id: "task", companyId: "company", assigneeAgentId: "agent", projectId: "project", status: options.succeeds && observations > 1 ? "done" : "in_progress" };
    }
    if (route === "/api/issues/task/runs") return [{ runId: "run" }];
    if (route === "/api/heartbeat-runs/run") {
      // Prove the observer keeps reading the same native run after its scheduled retry.
      if (observations > 1 && options.succeeds) return { ...structuredClone(run), status: "succeeded", nativePhase: "committed",
        resultJson: { finalizationPhase: "committed" } };
      if (observations > 1 && !options.neverCompletes) throw new Error("same-run recovery observed again");
      return structuredClone(run);
    }
    if (route === "/api/issues/task/workspace") throw new Error("recovered workspace reached");
    if (route.endsWith("/comments?order=asc") || route.endsWith("/interactions")) return [];
    throw new Error(`Unexpected read: ${route}`);
  });
  mocks.create.mockResolvedValue({ issueId: "task" });
  const context = { api: { origin: "https://qa.example.test", get, post: vi.fn(async () => ({ id: "project" })) }, page: {},
    company: { id: "company", issuePrefix: "QA" }, environmentId: "environment",
    agent: { id: "agent", name: "Agent", runtimeMode: "native", provider: "opencode", model: "model" } } as unknown as JourneyContext;
  const evidence = { checks: [] } as unknown as JourneyEvidence;
  const promise = runRepositoryContinuation(context, { own: vi.fn() } as unknown as TargetSession, "journey-1234567890123-abcdef12", evidence,
    { directory, deadlineAt });
  return { promise, directory, get, evidence };
}

it("keeps observing an eligible same-run retry under the original repository deadline", async () => {
  const f = await fixture();
  const assertion = expect(f.promise).rejects.toThrow("same-run recovery observed again");
  await assertion;
  expect(f.get.mock.calls.filter(([route]) => route === "/api/heartbeat-runs/run")).toHaveLength(2);
  const saved = JSON.parse(await readFile(path.join(f.directory, "repository-latest-task.json"), "utf8"));
  expect(saved.taskRuns[0]).toMatchObject({ id: "run", status: "failed", execution: { phase: "retry_scheduled" } });
  expect(f.evidence.checks).toEqual([]);
});

it("still rejects an exhausted recovery", async () => {
  const f = await fixture({ exhausted: true });
  await expect(f.promise).rejects.toThrow("agent_run_failed");
});

it("does not extend the campaign deadline for a recovery that never completes", async () => {
  const f = await fixture({ neverCompletes: true });
  const assertion = expect(f.promise).rejects.toThrow("repository_task_not_completed");
  await assertion;
});

it("reaches the workspace oracle after the same run recovers successfully", async () => {
  const f = await fixture({ succeeds: true });
  await expect(f.promise).rejects.toThrow("recovered workspace reached");
  const saved = JSON.parse(await readFile(path.join(f.directory, "repository-latest-task.json"), "utf8"));
  expect(saved.currentIssue.status).toBe("done");
  expect(saved.taskRuns).toHaveLength(1);
  expect(saved.taskRuns[0]).toMatchObject({ id: "run", status: "succeeded", nativePhase: "committed" });
  expect(f.get.mock.calls.some(([route]) => route === "/api/issues/task/workspace")).toBe(true);
  expect(mocks.create).toHaveBeenCalledTimes(1);
});

it("rejects a retry scheduled after the original campaign deadline", async () => {
  const f = await fixture({ lateRetry: true });
  await expect(f.promise).rejects.toThrow("agent_run_failed");
  expect(f.get.mock.calls.filter(([route]) => route === "/api/heartbeat-runs/run")).toHaveLength(1);
});
