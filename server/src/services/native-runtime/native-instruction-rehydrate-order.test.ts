import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { lstat, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import * as runtimeApi from "../../runtime-api.js";
import * as runner from "../../vendor/paperclip-runner/index.js";
import * as live from "./live-assigned-mcp-tools.js";
import { PaperclipRunnerToolAuthority } from "./paperclip-runner-tool-authority.js";
import { LIVE_APP_CONTRACT } from "./app-tool-contract.js";
import { createRunnerdBackend } from "./native-session-executor.js";
import { materializeAsset } from "./runtime-context.js";
import { removeRuntimeAssetTree } from "./runtime-asset-retention.js";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { agentInstructionRevisions, agents, companies, createDb, heartbeatRuns, issues, nativeRunFinalizations } from "@paperclipai/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "../../__tests__/helpers/embedded-postgres.js";
import { buildNativeExecutionInput } from "./native-execution-input.js";
import { nativeRuntimeContextFixture } from "./runtime-context.test-fixture.js";

const support = await getEmbeddedPostgresTestSupport();

(support.supported ? describe : describe.skip)("pinned instruction rehydration before live app discovery", () => {
  let db: ReturnType<typeof createDb>;
  let temp: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let home: string;
  beforeAll(async () => {
    temp = await startEmbeddedPostgresTestDatabase("paperclip-instruction-rehydrate-order-");
    db = createDb(temp.connectionString);
  }, 90_000);
  afterEach(async () => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    if (home) await removeRuntimeAssetTree(home).catch(() => rm(home, { recursive: true, force: true }));
  });
  afterAll(async () => { await temp?.cleanup(); });

  // A deploy restart resumes the interrupted run on a replacement server whose
  // local runtime-context-assets cache is empty. Live app discovery describes
  // the provider backend, which reads the pinned instruction bundle, so it must
  // not run until the pinned bundle has been rebuilt from its saved revision.
  it("rebuilds a missing pinned instruction bundle before describing the live app backend", async () => {
    home = await mkdtemp(join(tmpdir(), "instruction-rehydrate-order-"));
    vi.stubEnv("PAPERCLIP_HOME", home);
    vi.stubEnv("PAPERCLIP_RUNNER_BINARY", process.execPath);
    const companyId = randomUUID(), agentId = randomUUID(), issueId = randomUUID(), runId = randomUUID();
    const runnerInstanceId = randomUUID(), normalizedSessionId = randomUUID();
    const admitted = Buffer.from("# Admitted agent instructions\n");
    await db.insert(companies).values({ id: companyId, name: "Rehydrate", issuePrefix: `RH${companyId.slice(0, 5).toUpperCase()}` });
    await db.insert(agents).values({ id: agentId, companyId, name: "Agent", role: "engineer", adapterType: "paperclip_runner" });
    await db.insert(issues).values({ id: issueId, companyId, title: "Fixture", assigneeAgentId: agentId });
    await db.insert(agentInstructionRevisions).values({ companyId, agentId, entryFile: "AGENTS.md",
      contentBase64: admitted.toString("base64"), contentHash: "unused", byteLength: admitted.byteLength, source: "board" });

    const bundle = await materializeAsset([{ path: "AGENTS.md", content: admitted, mode: 0o444 }]);
    const runtimeContext = nativeRuntimeContextFixture();
    runtimeContext.instructions = { entryPath: "AGENTS.md", bundle };
    runtimeContext.mcp.assignmentSetId = LIVE_APP_CONTRACT;
    runtimeContext.aggregateDigest = runner.canonicalNativeRuntimeContextDigest(runtimeContext);
    const execution = buildNativeExecutionInput({
      companyId, agentId, runId, normalizedSessionId, provider: "codex",
      issue: { id: issueId, identifier: "RH-1", title: "Fixture", description: null, workMode: "standard" },
      taskPrompt: "Continue after a restart",
      workspace: { id: runId, cwd: "/workspace", repoUrl: null, repoRef: null, branchName: null },
      completionContract: {
        id: randomUUID(), sha256: `sha256:${"a".repeat(64)}`, schemaVersion: "paperclip.run-result.v1",
        contract: { revision: "1", objective: "Test", criteria: [{ id: "objective", requirement: "Answer" }] },
      },
      runtimeContext,
    });
    const claim = { controllerBootId: randomUUID(), attempt: 1, controllerGeneration: 1, leaseOwner: randomUUID() };
    await db.insert(heartbeatRuns).values({
      id: runId, companyId, agentId, scopeKind: "issue", issueId, nativeIssueId: issueId,
      runnerInstanceId, nativeSessionId: normalizedSessionId, status: "running", runtimeMode: "native",
      runnerProfileJson: { nativeExecutionInput: execution },
    });
    await db.insert(nativeRunFinalizations).values({
      companyId, issueId, runId, phase: "observed", ...claim, leaseExpiresAt: new Date(Date.now() + 60_000),
    });

    // The replacement server starts with no local runtime asset cache at all.
    const assetsRoot = dirname(dirname(bundle.rootPath));
    await removeRuntimeAssetTree(assetsRoot);
    await expect(lstat(assetsRoot)).rejects.toMatchObject({ code: "ENOENT" });

    const assignments = { prepareDirectTools: vi.fn(), directToolNames: [], deferDirectTools: vi.fn(), close: vi.fn() };
    vi.spyOn(runtimeApi, "resolveLocalRuntimeApiUrl").mockReturnValue("http://localhost");
    const bundlePresentAtDiscovery: boolean[] = [];
    const discover = vi.spyOn(live, "liveAppsForExecution").mockImplementation(async (_db, input) => {
      bundlePresentAtDiscovery.push(existsSync(bundle.rootPath));
      // The production discovery path: constructing the backend descriptor reads
      // the pinned system instructions from the local bundle (realpathSync).
      await runner.describeRunnerdNativeSessionBackend(input);
      return assignments as never;
    });
    vi.spyOn(PaperclipRunnerToolAuthority.prototype, "definitions").mockReturnValue([]);
    vi.spyOn(runner, "createNativeSessionBackend").mockImplementation(() => ({
      openSession: async () => ({ close: async () => {} }),
    } as never));

    await createRunnerdBackend({ db, execution, runnerInstanceId, toolCatalogStartup: { mode: "initial", claim } });

    expect(discover).toHaveBeenCalledOnce();
    expect(bundlePresentAtDiscovery).toEqual([true]);
    expect(await readFile(join(bundle.rootPath, "AGENTS.md"), "utf8")).toBe(admitted.toString("utf8"));
  });
});
