import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { and, eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { activityLog, agentFileRoots, agentInstructionRevisions, agents, assets, companies, heartbeatRuns, issues, companySkillRepositorySnapshots as snapshots,
  nativeRunFinalizations, storedObjectDeletions, createDb } from "@paperclipai/db";
import { startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { meterDatabaseStatements } from "./helpers/database-statement-meter.js";
import * as storageModule from "../storage/index.js";
import { createStorageService } from "../storage/service.js";
import { createLocalDiskStorageProvider } from "../storage/local-disk-provider.js";
import { buildNativeRuntimeContext, materializeAsset, prepareRuntimeContextSource, rehydratePinnedInstructionAsset, rehydratePinnedSkillAssets } from "../services/native-runtime/runtime-context.js";
import {
  clearPersistedInstructionBundleCacheForTests,
  durableInstructionBundleObjectKey,
  maxDurableInstructionBundleEncodedBytes,
  persistDurableInstructionBundle,
  readDurableInstructionBundleFiles,
} from "../services/native-runtime/runtime-instruction-bundle-storage.js";
import { requestCompanyStoredObjectDeletion } from "../services/tool-access/connections/stored-object-deletion.js";
import { agentInstructionRevisionService } from "../services/agent-instruction-revisions.js";
import { agentInstructionsService, resolveManagedInstructionsRoot } from "../services/agent-instructions.js";
import { nativeRuntimeContextFixture } from "../services/native-runtime/runtime-context.test-fixture.js";
import { canonicalNativeRuntimeContextDigest, parseNativeExecutionInput } from "../vendor/paperclip-runner/index.js";
import { preserveRuntimeSkillAssets, hasLocalRuntimeSkillObligations, migrateRuntimeSkillAssets, stageNativeRuntimeSkillAssets } from "../services/native-runtime/runtime-skill-preservation.js";
import { readEphemeralServerDataEligibility } from "../services/ephemeral-server-contract.js";
import { skillPackageMaintenance } from "../services/skill-package-maintenance.js";
import { removeRuntimeAssetTree } from "../services/native-runtime/runtime-asset-retention.js";

describe("admitted unversioned runtime skill preservation", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;
  let home: string;
  let storage: storageModule.StorageService;
  const previousHome = process.env.PAPERCLIP_HOME;
  beforeAll(async () => {
    database = await startEmbeddedPostgresTestDatabase("runtime-skill-preservation-");
    db = createDb(database.connectionString, { maxConnections: 6 });
    home = await fs.mkdtemp(path.join(os.tmpdir(), "runtime-skill-preservation-"));
    process.env.PAPERCLIP_HOME = home;
    // Real streaming storage/archives on disk with the same durable receipt
    // contract; no external provider credentials or HTTP mocks.
    storage = createStorageService({ ...createLocalDiskStorageProvider(path.join(home, "objects")), id: "s3" });
    vi.spyOn(storageModule, "getStorageService").mockReturnValue(storage);
  }, 90_000);
  afterEach(async () => {
    process.env.PAPERCLIP_HOME = home;
    clearPersistedInstructionBundleCacheForTests();
    await db.delete(storedObjectDeletions);
    await db.delete(activityLog);
    await db.delete(nativeRunFinalizations);
    await db.delete(heartbeatRuns);
    await db.delete(issues);
    await db.delete(assets);
    await db.delete(agentFileRoots);
    await db.delete(agents);
    await db.delete(snapshots);
    await db.delete(companies);
  });
  afterAll(async () => {
    vi.restoreAllMocks();
    if (previousHome === undefined) delete process.env.PAPERCLIP_HOME; else process.env.PAPERCLIP_HOME = previousHome;
    await db?.$client.end({ timeout: 1 });
    await database?.cleanup();
    if (home) await removeRuntimeAssetTree(home);
  });
  async function fixture(skill = "# original admitted skill\n") {
    const companyId = randomUUID(), agentId = randomUUID(), runId = randomUUID(), issueId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Skill preservation", issuePrefix: `R${companyId.slice(0, 6)}` });
    await db.insert(agents).values({ id: agentId, companyId, name: "Recovery source" });
    await db.insert(issues).values({ id: issueId, companyId, title: "Preserve admitted skill" });
    const bundle = await materializeAsset([
      { path: "SKILL.md", content: Buffer.from(skill), mode: 0o400 },
      { path: "scripts/run.sh", content: Buffer.from("#!/bin/sh\necho preserve\n"), mode: 0o500 },
      { path: "binary", content: Buffer.from([0, 255, 7]), mode: 0o444 },
    ]);
    const context = nativeRuntimeContextFixture();
    context.skills = [{ key: "legacy", runtimeName: "legacy", versionId: null, bundle }];
    context.aggregateDigest = canonicalNativeRuntimeContextDigest(context);
    const execution = parseNativeExecutionInput({ schema: "paperclip.native-execution-input.v3",
      binding: { companyId, runId, agentId, issueId, executionWorkspaceId: runId },
      task: { identifier: "PRESERVE-1", title: "Saved selection", description: null, prompt: "Read saved skills", workMode: "standard" },
      workspace: { cwd: "/tmp", repoUrl: null, repoRef: null, branchName: null },
      session: { normalizedSessionId: null, driverKind: "codex_app_server", protocolVersion: 1, lifecyclePolicy: { mode: "per_turn", idleTimeoutMs: null } },
      provider: { kind: "codex", model: null },
      completionContract: { id: "contract", sha256: "saved", schemaVersion: "paperclip.completion-contract.v1",
        contract: { revision: "1", objective: "Read saved skills", criteria: [{ id: "read", requirement: "Read skills" }] } },
      interactionResponses: [], credentialBindings: [], executionMode: "default", planningContext: null, runtimeContext: context });
    await db.insert(heartbeatRuns).values({ id: runId, companyId, agentId, nativeIssueId: issueId,
      runtimeMode: "native", status: "failed", finishedAt: new Date(),
      processPid: 1234, processStartedAt: new Date(0), runnerProfileJson: { nativeExecutionInput: execution, retainedWarning: "unresolved recovery" } });
    await db.insert(nativeRunFinalizations).values({ companyId, runId, issueId, phase: "terminal_failure", recoveryState: "blocked" });
    return { companyId, agentId, runId, issueId, context, bundle, execution };
  }
  it("blocks startup on a concrete local asset but ignores an unfinished ordinary admission", async () => {
    const f = await fixture();
    const [ordinary] = await db.insert(heartbeatRuns).values({ companyId: f.companyId, agentId: f.agentId,
      runtimeMode: "native", status: "running", contextSnapshot: {} }).returning();
    expect((await readEphemeralServerDataEligibility(db, { purpose: "startup" })).blockers)
      .toContain("runtime_skill_assets_require_migration");
    await preserveRuntimeSkillAssets(db, f, storage);
    expect((await readEphemeralServerDataEligibility(db, { purpose: "startup" })).blockers)
      .not.toContain("runtime_skill_assets_require_migration");
    expect((await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, ordinary!.id)))[0]!.contextSnapshot).toEqual({});
  });
  it("preserves exact bytes, modes and null pins for cold recovery without settling warnings or starting a turn", async () => {
    const f = await fixture();
    const before = (await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, f.runId)))[0]!;
    expect(await preserveRuntimeSkillAssets(db, f, storage)).toEqual({ preserved: 1 });
    const saved = (await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, f.runId)))[0]!;
    expect(saved).toEqual({ ...before, runnerProfileJson: { ...before.runnerProfileJson,
      nativeRuntimeSkillPreservation: saved.runnerProfileJson!.nativeRuntimeSkillPreservation } });
    expect((await db.select().from(nativeRunFinalizations).where(eq(nativeRunFinalizations.runId, f.runId)))[0])
      .toMatchObject({ phase: "terminal_failure", recoveryState: "blocked", leaseOwner: null });
    expect(await hasLocalRuntimeSkillObligations(db)).toBe(false);
    process.env.PAPERCLIP_HOME = path.join(home, `cold-${randomUUID()}`);
    const recovered = await rehydratePinnedSkillAssets(db, f, f.context);
    expect(recovered.aggregateDigest).toBe(f.context.aggregateDigest);
    expect(recovered.skills[0]!.versionId).toBeNull();
    const root = recovered.skills[0]!.bundle.rootPath;
    expect(root).not.toBe(f.bundle.rootPath);
    expect({ ...recovered.skills[0]!.bundle, rootPath: f.bundle.rootPath }).toEqual(f.bundle);
    expect(await fs.readFile(path.join(root, "binary"))).toEqual(Buffer.from([0, 255, 7]));
    expect((await fs.stat(path.join(root, "SKILL.md"))).mode & 0o777).toBe(0o400);
    expect((await fs.stat(path.join(root, "scripts/run.sh"))).mode & 0o777).toBe(0o500);
    expect(await fs.readFile(path.join(f.bundle.rootPath, "SKILL.md"), "utf8")).toBe("# original admitted skill\n");
    expect(await db.select().from(heartbeatRuns)).toHaveLength(1);
  });
  it("defers a preserved unversioned skill on reconnect until a launch needs its files", async () => {
    const f = await fixture();
    await preserveRuntimeSkillAssets(db, f, storage);
    await removeRuntimeAssetTree(f.bundle.rootPath);
    const meter = meterDatabaseStatements(db, database.connectionString);
    try {
      const before = meter.read();
      const source = await prepareRuntimeContextSource(db, f, f.context, { deferUntilStaged: true });
      await expect(fs.stat(f.bundle.rootPath)).rejects.toMatchObject({ code: "ENOENT" });
      expect(meter.read().statements - before.statements).toBe(1);
      const staged = await source.forStaging();
      expect(await fs.readFile(path.join(staged.skills[0]!.bundle.rootPath, "SKILL.md"), "utf8"))
        .toBe("# original admitted skill\n");
    } finally {
      meter.uninstall();
    }
  });
  it("does not defer a reconnect when the requested skill differs from the preserved one", async () => {
    const f = await fixture();
    await preserveRuntimeSkillAssets(db, f, storage);
    const changed = structuredClone(f.context);
    changed.skills[0]!.runtimeName = "other";
    changed.aggregateDigest = canonicalNativeRuntimeContextDigest(changed);
    await expect(prepareRuntimeContextSource(db, f, changed, { deferUntilStaged: true }))
      .rejects.toThrow("runtime_skill_preservation_required");
  });
  it("reuses an authenticated local bundle during a storage outage and restores a damaged cache from its package", async () => {
    const f = await fixture();
    await preserveRuntimeSkillAssets(db, f, storage);
    const get = vi.spyOn(storage, "getObject").mockRejectedValue(new Error("storage offline"));
    try {
      expect((await rehydratePinnedSkillAssets(db, f, f.context)).skills[0]!.bundle).toEqual(f.bundle);
      expect(get).not.toHaveBeenCalled();
    } finally { get.mockRestore(); }
    const file = path.join(f.bundle.rootPath, "SKILL.md");
    await fs.chmod(file, 0o600); await fs.writeFile(file, "damaged"); await fs.chmod(file, 0o400);
    const read = vi.spyOn(storage, "getObject");
    try {
      expect((await rehydratePinnedSkillAssets(db, f, f.context)).skills[0]!.bundle).toEqual(f.bundle);
      expect(read).toHaveBeenCalled();
      expect(await fs.readFile(file, "utf8")).toBe("# original admitted skill\n");
    } finally { read.mockRestore(); }
  });
  it("rejects changed source bytes and changed admitted input before receipt publication", async () => {
    const f = await fixture();
    const file = path.join(f.bundle.rootPath, "SKILL.md");
    await fs.chmod(file, 0o600); await fs.writeFile(file, "changed"); await fs.chmod(file, 0o400);
    await expect(preserveRuntimeSkillAssets(db, f, storage)).rejects.toThrow("source_changed");
    expect((await db.select().from(snapshots))).toHaveLength(0);
    const g = await fixture();
    const put = storage.putFile.bind(storage);
    const spy = vi.spyOn(storage, "putFile").mockImplementation(async input => {
      const result = await put(input);
      await db.update(heartbeatRuns).set({ runnerProfileJson: { nativeExecutionInput: { ...g.execution,
        task: { ...g.execution.task, prompt: "new admitted intent" } } } }).where(eq(heartbeatRuns.id, g.runId));
      return result;
    });
    try { await expect(preserveRuntimeSkillAssets(db, g, storage)).rejects.toThrow("binding_changed"); }
    finally { spy.mockRestore(); }
    expect((await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, g.runId)))[0]!.runnerProfileJson)
      .not.toHaveProperty("nativeRuntimeSkillPreservation");
  });
  it("fails closed for missing/corrupt durable receipts and refuses another company's run", async () => {
    const f = await fixture();
    await expect(preserveRuntimeSkillAssets(db, { ...f, companyId: randomUUID() }, storage)).rejects.toThrow("source_unavailable");
    await preserveRuntimeSkillAssets(db, f, storage);
    const [snapshot] = await db.select().from(snapshots).where(eq(snapshots.companyId, f.companyId));
    await db.update(snapshots).set({ storage: null }).where(eq(snapshots.id, snapshot!.id));
    expect(await hasLocalRuntimeSkillObligations(db)).toBe(true);
    await db.update(snapshots).set({ storage: { ...snapshot!.storage!, durable: false } }).where(eq(snapshots.id, snapshot!.id));
    expect(await hasLocalRuntimeSkillObligations(db)).toBe(true);
    await expect(rehydratePinnedSkillAssets(db, f, f.context)).rejects.toThrow("package_not_durable");
    await db.update(snapshots).set({ storage: snapshot!.storage }).where(eq(snapshots.id, snapshot!.id));
    const [run] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, f.runId));
    const receipt = run!.runnerProfileJson!.nativeRuntimeSkillPreservation as { assets: Array<{ manifestText: string }> };
    receipt.assets[0]!.manifestText += " ";
    await db.update(heartbeatRuns).set({ runnerProfileJson: { ...run!.runnerProfileJson, nativeRuntimeSkillPreservation: receipt } })
      .where(eq(heartbeatRuns.id, f.runId));
    expect(await hasLocalRuntimeSkillObligations(db)).toBe(true);
    await expect(rehydratePinnedSkillAssets(db, f, f.context)).rejects.toThrow("manifest_digest_mismatch");
  });
  it("copies a running owner's immutable asset without taking its lease, changing its state, or requiring completion", async () => {
    const f = await fixture();
    const controllerBootId = randomUUID(), controllerLeaseExpiresAt = new Date(Date.now() + 600_000);
    await db.update(heartbeatRuns).set({ status: "running", finishedAt: null, controllerBootId, controllerLeaseExpiresAt })
      .where(eq(heartbeatRuns.id, f.runId));
    await db.update(nativeRunFinalizations).set({ leaseOwner: "original-live-owner" }).where(eq(nativeRunFinalizations.runId, f.runId));
    const preview = await migrateRuntimeSkillAssets(db, { companyId: f.companyId });
    expect(preview.results).toEqual([{ runId: f.runId, status: "candidate" }]);
    expect(await hasLocalRuntimeSkillObligations(db)).toBe(true);
    expect((await migrateRuntimeSkillAssets(db, { companyId: f.companyId, apply: true }, storage)).results)
      .toEqual([{ runId: f.runId, status: "preserved", preserved: 1 }]);
    expect(await hasLocalRuntimeSkillObligations(db)).toBe(false);
    expect((await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, f.runId)))[0])
      .toMatchObject({ status: "running", finishedAt: null, controllerBootId, controllerLeaseExpiresAt, processPid: 1234 });
    expect((await db.select().from(nativeRunFinalizations).where(eq(nativeRunFinalizations.runId, f.runId)))[0])
      .toMatchObject({ phase: "terminal_failure", recoveryState: "blocked", leaseOwner: "original-live-owner" });
    await removeRuntimeAssetTree(f.bundle.rootPath);
    expect(await preserveRuntimeSkillAssets(db, f, storage)).toEqual({ preserved: 1 });
  });
  it("names a retained run whose bundle left this disk and still saves the runs after it", async () => {
    const lost = await fixture("# lost admitted skill\n"), kept = await fixture("# kept admitted skill\n");
    await removeRuntimeAssetTree(lost.bundle.rootPath);
    const page = await migrateRuntimeSkillAssets(db, { apply: true }, storage);
    expect([...page.results].sort((a, b) => a.runId.localeCompare(b.runId))).toEqual([
      { runId: lost.runId, status: "unsaved", code: "runtime_skill_source_absent:missing" },
      { runId: kept.runId, status: "preserved", preserved: 1 },
    ].sort((a, b) => a.runId.localeCompare(b.runId)));
    expect((await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, kept.runId)))[0]!.runnerProfileJson)
      .toHaveProperty("nativeRuntimeSkillPreservation");
    expect((await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, lost.runId)))[0]!.runnerProfileJson)
      .not.toHaveProperty("nativeRuntimeSkillPreservation");
    expect(await hasLocalRuntimeSkillObligations(db)).toBe(true);
  });
  it("retains the original receipt through a contract revision but rejects a changed admitted asset or binding", async () => {
    const f = await fixture();
    await preserveRuntimeSkillAssets(db, f, storage);
    const [run] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, f.runId));
    const profile = run!.runnerProfileJson!;
    await db.update(heartbeatRuns).set({ runnerProfileJson: { ...profile,
      nativeExecutionInput: { ...f.execution, task: { ...f.execution.task, prompt: "Revised task contract" } } } })
      .where(eq(heartbeatRuns.id, f.runId));
    expect(await hasLocalRuntimeSkillObligations(db)).toBe(false);
    process.env.PAPERCLIP_HOME = path.join(home, `revision-${randomUUID()}`);
    expect((await rehydratePinnedSkillAssets(db, f, f.context)).skills[0]!.bundle.digest).toBe(f.bundle.digest);
    const changed = structuredClone(f.context);
    changed.skills[0]!.runtimeName = "different-admitted-selection";
    changed.aggregateDigest = canonicalNativeRuntimeContextDigest(changed);
    await db.update(heartbeatRuns).set({ runnerProfileJson: { ...profile,
      nativeExecutionInput: { ...f.execution, runtimeContext: changed } } }).where(eq(heartbeatRuns.id, f.runId));
    expect(await hasLocalRuntimeSkillObligations(db)).toBe(true);
    await expect(rehydratePinnedSkillAssets(db, f, changed)).rejects.toThrow("preservation_required");
    await db.update(heartbeatRuns).set({ runnerProfileJson: { ...profile,
      nativeExecutionInput: { ...f.execution, binding: { ...f.execution.binding, executionWorkspaceId: randomUUID() } } } })
      .where(eq(heartbeatRuns.id, f.runId));
    expect(await hasLocalRuntimeSkillObligations(db)).toBe(true);
  });
  it("keeps referenced packages through orphan collection and observes a receipt committed while deletion waits", async () => {
    const f = await fixture();
    await preserveRuntimeSkillAssets(db, f, storage);
    const [run] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, f.runId));
    const receipt = run!.runnerProfileJson!.nativeRuntimeSkillPreservation;
    const [snapshot] = await db.select().from(snapshots).where(eq(snapshots.companyId, f.companyId));
    await db.update(snapshots).set({ createdAt: new Date(0) }).where(eq(snapshots.id, snapshot!.id));
    expect((await skillPackageMaintenance(db, storage).collectOrphans({ companyId: f.companyId, apply: true })).removed).toBe(0);
    await db.update(heartbeatRuns).set({ runnerProfileJson: { nativeExecutionInput: f.execution } }).where(eq(heartbeatRuns.id, f.runId));
    let unlock!: () => void, locked!: () => void, waiting!: () => void;
    const release = new Promise<void>(resolve => { unlock = resolve; });
    const acquired = new Promise<void>(resolve => { locked = resolve; });
    const deleting = new Promise<void>(resolve => { waiting = resolve; });
    const publisher = db.transaction(async tx => {
      await tx.select().from(snapshots).where(eq(snapshots.id, snapshot!.id)).for("update");
      await tx.update(heartbeatRuns).set({ runnerProfileJson: { nativeExecutionInput: f.execution,
        nativeRuntimeSkillPreservation: receipt } }).where(eq(heartbeatRuns.id, f.runId));
      locked(); await release;
    });
    await acquired;
    const debug = db.$client.options.debug;
    db.$client.options.debug = (_connection, query) => { if (query.includes('from "company_skill_repository_snapshots"') && query.includes("for update")) waiting(); };
    try {
      const collection = skillPackageMaintenance(db, storage).collectOrphans({ companyId: f.companyId, apply: true });
      await deleting; unlock(); await publisher;
      expect((await collection).removed).toBe(0);
    } finally { unlock(); db.$client.options.debug = debug; }
    expect(await hasLocalRuntimeSkillObligations(db)).toBe(false);
    expect(await db.select().from(snapshots).where(and(eq(snapshots.companyId, f.companyId), eq(snapshots.id, snapshot!.id))))
      .toHaveLength(1);
  });

  it("rebuilds an admitted instruction bundle that is missing on a new controller host", async () => {
    const companyId = randomUUID(), agentId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Instruction rehydration", issuePrefix: `I${companyId.slice(0, 6)}` });
    await db.insert(agents).values({ id: agentId, companyId, name: "Rehydrated" });
    const admitted = Buffer.from("# Admitted instructions\n");
    for (const content of [admitted, Buffer.from("# Edited after admission\n")]) {
      await db.insert(agentInstructionRevisions).values({ companyId, agentId, entryFile: "AGENTS.md", contentBase64: content.toString("base64"),
        contentHash: "unused", byteLength: content.byteLength, source: "board" });
    }
    const bundle = await materializeAsset([{ path: "AGENTS.md", content: admitted, mode: 0o444 }]);
    const context = nativeRuntimeContextFixture();
    context.instructions = { entryPath: "AGENTS.md", bundle };
    await removeRuntimeAssetTree(bundle.rootPath);
    await fs.rm(path.join(home, "instances", "default", "runtime-context-assets", "manifests", `${bundle.digest}.json`), { force: true });
    await expect(fs.lstat(bundle.rootPath)).rejects.toMatchObject({ code: "ENOENT" });
    const rehydrated = await rehydratePinnedInstructionAsset(db, { companyId, agentId }, context);
    expect(rehydrated.instructions.bundle).toEqual(bundle);
    expect(await fs.readFile(path.join(bundle.rootPath, "AGENTS.md"), "utf8")).toBe("# Admitted instructions\n");
    const elsewhere = { ...context, instructions: { ...context.instructions, bundle: { ...bundle, rootPath: "/other-home/runtime-context-assets/bundles/x" } } };
    expect(await rehydratePinnedInstructionAsset(db, { companyId, agentId }, elsewhere)).toBe(elsewhere);
  });

  it("rehydrates multi-file pinned instruction bundles after container restart even when entry was edited after admission", async () => {
    const companyId = randomUUID(), agentId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Multi-file rehydration", issuePrefix: `M${companyId.slice(0, 6)}` });
    const managedRoot = path.join(home, "managed-instructions", companyId, agentId);
    await fs.mkdir(path.join(managedRoot, "references"), { recursive: true });
    const admittedEntry = Buffer.from("# Admitted multi-file v1\n");
    const editedEntry = Buffer.from("# Edited after admission v2\n");
    const sibling = Buffer.from("Sibling policy rules.\n");
    await fs.writeFile(path.join(managedRoot, "AGENTS.md"), editedEntry);
    await fs.writeFile(path.join(managedRoot, "references", "policy.md"), sibling);
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "MultiFileAgent",
      adapterConfig: { instructionsBundleMode: "managed", instructionsRootPath: managedRoot, instructionsEntryFile: "AGENTS.md" },
    });
    for (const content of [admittedEntry, editedEntry]) {
      await db.insert(agentInstructionRevisions).values({
        companyId,
        agentId,
        entryFile: "AGENTS.md",
        contentBase64: content.toString("base64"),
        contentHash: createHash("sha256").update(content).digest("hex"),
        byteLength: content.byteLength,
        source: "board",
      });
    }
    const bundle = await materializeAsset([
      { path: "AGENTS.md", content: admittedEntry, mode: 0o444 },
      { path: "references/policy.md", content: sibling, mode: 0o444 },
    ]);
    const context = nativeRuntimeContextFixture();
    context.instructions = { entryPath: "AGENTS.md", bundle };
    // Simulate container restart with an empty ephemeral runtime-context-assets directory.
    await removeRuntimeAssetTree(path.dirname(path.dirname(bundle.rootPath)));
    await expect(fs.lstat(bundle.rootPath)).rejects.toMatchObject({ code: "ENOENT" });

    const rehydrated = await rehydratePinnedInstructionAsset(db, { companyId, agentId }, context);
    expect(rehydrated.instructions.bundle).toEqual(bundle);
    expect(await fs.readFile(path.join(bundle.rootPath, "AGENTS.md"), "utf8")).toBe("# Admitted multi-file v1\n");
    expect(await fs.readFile(path.join(bundle.rootPath, "references", "policy.md"), "utf8")).toBe("Sibling policy rules.\n");
  });

  it("rehydrates single-file and multi-file durable agentFileRoots bundles after restart without legacy revisions", async () => {
    const companyId = randomUUID(), agentId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Durable rehydration", issuePrefix: `D${companyId.slice(0, 6)}` });
    // Configured entryFile changed after admission, and no legacy agentInstructionRevisions exist.
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "DurableAgent",
      adapterConfig: { instructionsBundleMode: "managed", instructionsEntryFile: "NEW_ENTRY.md" },
    });
    const entryBytes = Buffer.from("# Durable AGENTS instructions\n");
    const siblingBytes = Buffer.from("Connector reference notes.\n");
    const putDurable = async (relativePath: string, bytes: Buffer) => {
      const sha = createHash("sha256").update(bytes).digest("hex");
      const stored = await storage.putFile({
        companyId,
        namespace: `agent-files/${agentId}`,
        originalFilename: path.basename(relativePath),
        contentType: "application/octet-stream",
        body: bytes,
      });
      return { path: relativePath, kind: "file" as const, mode: 0o644, size: bytes.byteLength, sha256: sha, objectKey: stored.objectKey };
    };
    const entryMeta = await putDurable("AGENTS.md", entryBytes);
    const siblingMeta = await putDurable("notes/context.md", siblingBytes);
    await db.insert(agentFileRoots).values({
      companyId,
      agentId,
      generation: randomUUID(),
      entries: [entryMeta, siblingMeta],
    });

    // 1. Single-file bundle (agent_files mode)
    const singleBundle = await materializeAsset([{ path: "AGENTS.md", content: entryBytes, mode: 0o444 }]);
    const singleContext = nativeRuntimeContextFixture();
    singleContext.instructions = { entryPath: "AGENTS.md", bundle: singleBundle };

    // 2. Multi-file bundle
    const multiBundle = await materializeAsset([
      { path: "AGENTS.md", content: entryBytes, mode: 0o444 },
      { path: "notes/context.md", content: siblingBytes, mode: 0o444 },
    ]);
    const multiContext = nativeRuntimeContextFixture();
    multiContext.instructions = { entryPath: "AGENTS.md", bundle: multiBundle };

    // Wipe runtime-context-assets completely (simulating ephemeral container restart).
    await removeRuntimeAssetTree(path.dirname(path.dirname(singleBundle.rootPath)));
    await expect(fs.lstat(singleBundle.rootPath)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(fs.lstat(multiBundle.rootPath)).rejects.toMatchObject({ code: "ENOENT" });

    const rehydratedSingle = await rehydratePinnedInstructionAsset(db, { companyId, agentId }, singleContext);
    expect(rehydratedSingle.instructions.bundle).toEqual(singleBundle);
    expect(await fs.readFile(path.join(singleBundle.rootPath, "AGENTS.md"), "utf8")).toBe("# Durable AGENTS instructions\n");

    const rehydratedMulti = await rehydratePinnedInstructionAsset(db, { companyId, agentId }, multiContext);
    expect(rehydratedMulti.instructions.bundle).toEqual(multiBundle);
    expect(await fs.readFile(path.join(multiBundle.rootPath, "AGENTS.md"), "utf8")).toBe("# Durable AGENTS instructions\n");
    expect(await fs.readFile(path.join(multiBundle.rootPath, "notes", "context.md"), "utf8")).toBe("Connector reference notes.\n");
  });

  it.each([
    { mode: "local", deferUntilStaged: false, remoteLaunch: false, archives: false },
    { mode: "resume", deferUntilStaged: true, remoteLaunch: false, archives: false },
    { mode: "remote directory", deferUntilStaged: false, remoteLaunch: true, archives: false },
    { mode: "remote archive", deferUntilStaged: false, remoteLaunch: true, archives: true },
  ])("repairs partial pinned instructions for $mode staging", async ({ deferUntilStaged, remoteLaunch, archives }) => {
    const companyId = randomUUID(), agentId = randomUUID(), runId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Staging rehydration", issuePrefix: `S${companyId.slice(0, 6)}` });
    await db.insert(agents).values({ id: agentId, companyId, name: "StagingAgent" });
    await db.insert(heartbeatRuns).values({
      id: runId,
      companyId,
      agentId,
      runtimeMode: "native",
      status: "running",
      runnerProfileJson: {},
      contextSnapshot: {},
    });
    const admitted = Buffer.from("# Staged instruction bundle\n");
    await db.insert(agentInstructionRevisions).values({
      companyId,
      agentId,
      entryFile: "AGENTS.md",
      contentBase64: admitted.toString("base64"),
      contentHash: createHash("sha256").update(admitted).digest("hex"),
      byteLength: admitted.byteLength,
      source: "board",
    });
    const bundle = await materializeAsset([{ path: "AGENTS.md", content: admitted, mode: 0o444 }]);
    const context = nativeRuntimeContextFixture();
    context.instructions = { entryPath: "AGENTS.md", bundle };
    context.skills = [];

    // Leave manifest intact but replace bundle directory with an empty directory (corrupt/partial state).
    await removeRuntimeAssetTree(bundle.rootPath);
    await fs.mkdir(bundle.rootPath, { recursive: true });

    const prepared = await prepareRuntimeContextSource(db, { companyId, runId, agentId }, context, { deferUntilStaged, remoteLaunch });
    expect(await fs.readdir(bundle.rootPath)).toEqual(deferUntilStaged || remoteLaunch ? [] : ["AGENTS.md"]);
    const staged = await prepared.forStaging(archives ? new Map() : undefined);
    expect(staged.instructions.bundle).toEqual(bundle);
    expect(await fs.readFile(path.join(bundle.rootPath, "AGENTS.md"), "utf8")).toBe("# Staged instruction bundle\n");
  });

  it("rehydrates an admitted multi-file durable bundle after a real save replaces agentFileRoots and container restarts", async () => {
    const previousDurable = process.env.PAPERCLIP_DURABLE_AGENT_FILES;
    process.env.PAPERCLIP_DURABLE_AGENT_FILES = "true";
    try {
      const companyId = randomUUID(), agentId = randomUUID(), runId = randomUUID();
      await db.insert(companies).values({ id: companyId, name: "Durable save rehydration", issuePrefix: `S${companyId.slice(0, 6)}` });
      await db.insert(agents).values({
        id: agentId,
        companyId,
        name: "DurableSavedAgent",
        adapterConfig: { instructionsBundleMode: "managed", instructionsEntryFile: "AGENTS.md" },
      });
      await db.insert(agentFileRoots).values({
        companyId,
        agentId,
        generation: randomUUID(),
        entries: [],
      });
      const [agent] = await db.select().from(agents).where(eq(agents.id, agentId));
      const boardActor = { type: "board" as const, userId: "local-board", source: "local_implicit" as const, isInstanceAdmin: true };
      const revisionsSvc = agentInstructionRevisionService(db);
      const instructionsSvc = agentInstructionsService(db);

      const initialCommit = await revisionsSvc.commit({
        companyId,
        agentId,
        entryFile: "AGENTS.md",
        content: "# Admitted durable v1\n",
        baseRevisionId: null,
        source: "board",
      }, boardActor);
      await instructionsSvc.writeFile(agent!, "references/guide.md", "Durable sibling guide.\n");

      const admittedContext = await buildNativeRuntimeContext({
        db,
        agent: agent!,
        runId,
        runtimeConfig: {},
        runtimeSkillEntries: [],
        appTools: "disabled",
      });
      expect(admittedContext.instructions.bundle.fileCount).toBe(2);

      // Edit AGENTS.md through the real save service (replaces agentFileRoots head without inserting legacy revisions).
      await revisionsSvc.commit({
        companyId,
        agentId,
        entryFile: "AGENTS.md",
        content: "# Edited via real save service v2\n",
        baseRevisionId: initialCommit.revision.id,
        source: "board",
      }, boardActor);
      expect(await db.select().from(agentInstructionRevisions).where(eq(agentInstructionRevisions.agentId, agentId))).toHaveLength(0);

      // Simulate an ephemeral container restart: wipe runtime-context-assets AND the local managed projection.
      await removeRuntimeAssetTree(path.dirname(path.dirname(admittedContext.instructions.bundle.rootPath)));
      await fs.rm(resolveManagedInstructionsRoot(agent!), { recursive: true, force: true });
      await expect(fs.lstat(admittedContext.instructions.bundle.rootPath)).rejects.toMatchObject({ code: "ENOENT" });

      const rehydrated = await rehydratePinnedInstructionAsset(db, { companyId, agentId }, admittedContext);
      expect(rehydrated.instructions.bundle).toEqual(admittedContext.instructions.bundle);
      expect(await fs.readFile(path.join(admittedContext.instructions.bundle.rootPath, "AGENTS.md"), "utf8"))
        .toBe("# Admitted durable v1\n");
      expect(await fs.readFile(path.join(admittedContext.instructions.bundle.rootPath, "references", "guide.md"), "utf8"))
        .toBe("Durable sibling guide.\n");

      // Snapshot is tracked in `assets` so company deletion queues all versions for S3 removal.
      const expectedKey = durableInstructionBundleObjectKey(companyId, admittedContext.instructions.bundle.digest);
      await db.transaction(async (tx) => {
        await requestCompanyStoredObjectDeletion(tx as unknown as typeof db, companyId);
      });
      const queuedDeletions = await db
        .select({ objectKey: storedObjectDeletions.objectKey })
        .from(storedObjectDeletions)
        .where(eq(storedObjectDeletions.companyId, companyId));
      expect(queuedDeletions.map((row) => row.objectKey)).toContain(expectedKey);
    } finally {
      if (previousDurable === undefined) delete process.env.PAPERCLIP_DURABLE_AGENT_FILES;
      else process.env.PAPERCLIP_DURABLE_AGENT_FILES = previousDurable;
    }
  });

  it("aborts stalled durable instruction bundle uploads and downloads within the deadline and keeps write/read limits aligned", async () => {
    const companyId = randomUUID(), agentId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Stalled storage", issuePrefix: `T${companyId.slice(0, 6)}` });
    await db.insert(agents).values({ id: agentId, companyId, name: "StalledAgent" });
    const files = [{ path: "AGENTS.md", content: Buffer.from("# Stalled test\n"), mode: 0o444 }];
    const bundle = await materializeAsset(files);

    const stalledStorage = {
      ...storage,
      headObject: vi.fn(async () => ({ exists: false })),
      putFile: vi.fn(async (input: Parameters<typeof storage.putFile>[0]) => new Promise<Awaited<ReturnType<typeof storage.putFile>>>((_resolve, reject) => {
        input.signal?.addEventListener("abort", () => reject(input.signal!.reason), { once: true });
      })),
      getObject: vi.fn(async () => ({
        stream: new Readable({ read() {} }),
      })),
      deleteObject: vi.fn(async () => undefined),
    } as unknown as storageModule.StorageService;

    const maxEncodedBytes = maxDurableInstructionBundleEncodedBytes(10_000, 64 * 1024 * 1024);
    // Covers 64 MiB base64 + 10,000 long paths (~512+ chars each) + JSON overhead.
    expect(maxEncodedBytes).toBeGreaterThan(Math.ceil((64 * 1024 * 1024 * 4) / 3) + 10_000 * 600);

    await expect(
      persistDurableInstructionBundle(db, { companyId, agentId }, bundle, files, {
        maxEncodedBytes,
        timeoutMs: 50,
        storage: stalledStorage,
      }),
    ).rejects.toThrow();
    expect(stalledStorage.putFile).toHaveBeenCalledTimes(1);

    // A DB registration failure must never delete an existing shared S3 snapshot.
    const failingDb = {
      insert: () => ({
        values: () => ({
          onConflictDoNothing: async () => {
            throw new Error("simulated transient DB error");
          },
        }),
      }),
    } as unknown as typeof db;
    await expect(
      persistDurableInstructionBundle(failingDb, { companyId, agentId }, bundle, files, {
        maxEncodedBytes,
        timeoutMs: 50,
        storage: stalledStorage,
      }),
    ).rejects.toThrow("simulated transient DB error");
    expect(stalledStorage.deleteObject).not.toHaveBeenCalled();

    const startedAt = Date.now();
    const readResult = await readDurableInstructionBundleFiles(companyId, bundle, (p) => p, {
      maxEncodedBytes,
      timeoutMs: 50,
      storage: stalledStorage,
    });
    expect(readResult).toBeNull();
    expect(Date.now() - startedAt).toBeLessThan(1_000);
  });

  it("fast-paths warm stageNativeRuntimeSkillAssets via verified metadata and invalidates on durability or content change", async () => {
    const first = await fixture("# warm cached skill v1\n");
    const secondRunId = randomUUID();
    await db.insert(heartbeatRuns).values({
      id: secondRunId,
      companyId: first.companyId,
      agentId: first.agentId,
      nativeIssueId: first.issueId,
      runtimeMode: "native",
      status: "running",
      runnerProfileJson: {},
    });
    const secondExecution = parseNativeExecutionInput({
      ...first.execution,
      binding: { ...first.execution.binding, runId: secondRunId },
    });

    // Cold turn: uploads and verifies durability via storage.getObject.
    const coldGetSpy = vi.spyOn(storage, "getObject");
    let firstStaged;
    try {
      firstStaged = await stageNativeRuntimeSkillAssets(db, {
        companyId: first.companyId,
        agentId: first.agentId,
        runId: first.runId,
        issueId: first.issueId,
        execution: first.execution,
      }, storage);
      expect(firstStaged).not.toBeNull();
      expect(coldGetSpy).toHaveBeenCalled();
    } finally {
      coldGetSpy.mockRestore();
    }

    // Warm turn with the same content-addressed bundle: reuses verified durable package without S3 download
    // and overlaps the receipt check with the batched snapshot durability query in 1 DB wait.
    const warmGetSpy = vi.spyOn(storage, "getObject");
    const meter = meterDatabaseStatements(db, database.connectionString);
    try {
      const before = meter.read();
      const warmStaged = await stageNativeRuntimeSkillAssets(db, {
        companyId: first.companyId,
        agentId: first.agentId,
        runId: secondRunId,
        issueId: first.issueId,
        execution: secondExecution,
      }, storage);
      const after = meter.read();
      expect(warmStaged).not.toBeNull();
      expect(warmStaged!.receipt.assets[0]!.packageSnapshotId).toBe(firstStaged!.receipt.assets[0]!.packageSnapshotId);
      expect(warmGetSpy).not.toHaveBeenCalled();
      expect(after.waits - before.waits).toBe(1);

      // Retried/recovered run with a saved receipt: reuses the preloaded package row instead of issuing a 3rd query.
      await db.update(heartbeatRuns).set({
        runnerProfileJson: { nativeRuntimeSkillPreservation: warmStaged!.receipt },
      }).where(eq(heartbeatRuns.id, secondRunId));
      const beforeRetry = meter.read();
      const retryStaged = await stageNativeRuntimeSkillAssets(db, {
        companyId: first.companyId,
        agentId: first.agentId,
        runId: secondRunId,
        issueId: first.issueId,
        execution: secondExecution,
      }, storage);
      const afterRetry = meter.read();
      expect(retryStaged).not.toBeNull();
      expect(retryStaged!.receipt.assets[0]!.packageSnapshotId).toBe(firstStaged!.receipt.assets[0]!.packageSnapshotId);
      expect(afterRetry.waits - beforeRetry.waits).toBe(1);
      expect(afterRetry.statements - beforeRetry.statements).toBe(2);
      await db.update(heartbeatRuns).set({ runnerProfileJson: {} }).where(eq(heartbeatRuns.id, secondRunId));
    } finally {
      meter.uninstall();
      warmGetSpy.mockRestore();
    }

    // Invalidation on durability loss: marking the snapshot non-durable forces re-verification.
    const [snapshot] = await db.select().from(snapshots).where(eq(snapshots.companyId, first.companyId));
    await db.update(snapshots).set({ storage: { ...snapshot!.storage!, durable: false } }).where(eq(snapshots.id, snapshot!.id));
    const reverifySpy = vi.spyOn(storage, "getObject");
    try {
      const restaged = await stageNativeRuntimeSkillAssets(db, {
        companyId: first.companyId,
        agentId: first.agentId,
        runId: secondRunId,
        issueId: first.issueId,
        execution: secondExecution,
      }, storage);
      expect(restaged).not.toBeNull();
      expect(reverifySpy).toHaveBeenCalled();
    } finally {
      reverifySpy.mockRestore();
    }

    // Company isolation: another company with identical skill bytes must not reuse the first company's snapshot.
    const otherCompany = await fixture("# warm cached skill v1\n");
    const otherCompanyGetSpy = vi.spyOn(storage, "getObject");
    try {
      const otherStaged = await stageNativeRuntimeSkillAssets(db, {
        companyId: otherCompany.companyId,
        agentId: otherCompany.agentId,
        runId: otherCompany.runId,
        issueId: otherCompany.issueId,
        execution: otherCompany.execution,
      }, storage);
      expect(otherStaged).not.toBeNull();
      expect(otherStaged!.receipt.assets[0]!.packageSnapshotId).not.toBe(firstStaged!.receipt.assets[0]!.packageSnapshotId);
      expect(otherCompanyGetSpy).toHaveBeenCalled();
    } finally {
      otherCompanyGetSpy.mockRestore();
    }
  });

  it("batches verified-cache snapshot durability checks into one query for multi-skill warm runs and fails closed when one snapshot loses durability", async () => {
    const base = await fixture("# multi-skill alpha\n");
    if (!("runtimeContext" in base.execution)) throw new Error("expected v2 runtimeContext");
    const extraBundles = await Promise.all([
      materializeAsset([{ path: "SKILL.md", content: Buffer.from("# multi-skill beta\n"), mode: 0o444 }]),
      materializeAsset([{ path: "SKILL.md", content: Buffer.from("# multi-skill gamma\n"), mode: 0o444 }]),
    ]);
    const multiSkills = [
      ...base.execution.runtimeContext.skills,
      { key: "local/beta", runtimeName: "beta", versionId: null, bundle: extraBundles[0]! },
      { key: "local/gamma", runtimeName: "gamma", versionId: null, bundle: extraBundles[1]! },
    ];
    const multiContext = {
      ...base.execution.runtimeContext,
      skills: multiSkills,
    };
    const multiContextWithDigest = {
      ...multiContext,
      aggregateDigest: canonicalNativeRuntimeContextDigest(multiContext),
    };
    const firstMultiExecution = parseNativeExecutionInput({
      ...base.execution,
      runtimeContext: multiContextWithDigest,
    });
    const secondRunId = randomUUID();
    await db.insert(heartbeatRuns).values({
      id: secondRunId,
      companyId: base.companyId,
      agentId: base.agentId,
      nativeIssueId: base.issueId,
      runtimeMode: "native",
      status: "running",
      runnerProfileJson: {},
    });
    const secondMultiExecution = parseNativeExecutionInput({
      ...firstMultiExecution,
      binding: { ...firstMultiExecution.binding, runId: secondRunId },
    });

    // Cold turn populates verified cache for all 3 skills.
    const coldStaged = await stageNativeRuntimeSkillAssets(db, {
      companyId: base.companyId,
      agentId: base.agentId,
      runId: base.runId,
      issueId: base.issueId,
      execution: firstMultiExecution,
    }, storage);
    expect(coldStaged?.receipt.assets).toHaveLength(3);

    // Warm turn with 3 cached skills: 1 batched skill_package_snapshots SELECT (plus 1 heartbeat_runs SELECT = 2 total) and 0 S3 downloads.
    const warmSelectSpy = vi.spyOn(db, "select");
    const warmGetSpy = vi.spyOn(storage, "getObject");
    try {
      const warmStaged = await stageNativeRuntimeSkillAssets(db, {
        companyId: base.companyId,
        agentId: base.agentId,
        runId: secondRunId,
        issueId: base.issueId,
        execution: secondMultiExecution,
      }, storage);
      expect(warmStaged?.receipt.assets.map((asset) => asset.packageSnapshotId)).toEqual(
        coldStaged!.receipt.assets.map((asset) => asset.packageSnapshotId),
      );
      expect(warmSelectSpy).toHaveBeenCalledTimes(2);
      expect(warmGetSpy).not.toHaveBeenCalled();
    } finally {
      warmSelectSpy.mockRestore();
      warmGetSpy.mockRestore();
    }

    // Invalidate durability on 1 of the 3 snapshots: only that skill re-verifies from S3,
    // while the other 2 skills remain cached with zero object-store reads.
    const targetSnapshotId = coldStaged!.receipt.assets[1]!.packageSnapshotId;
    const cachedSnapshotIds = [
      coldStaged!.receipt.assets[0]!.packageSnapshotId,
      coldStaged!.receipt.assets[2]!.packageSnapshotId,
    ];
    const [targetRow] = await db.select().from(snapshots).where(eq(snapshots.id, targetSnapshotId));
    await db.update(snapshots).set({ storage: { ...targetRow!.storage!, durable: false } }).where(eq(snapshots.id, targetSnapshotId));
    const partialGetSpy = vi.spyOn(storage, "getObject");
    try {
      const restaged = await stageNativeRuntimeSkillAssets(db, {
        companyId: base.companyId,
        agentId: base.agentId,
        runId: secondRunId,
        issueId: base.issueId,
        execution: secondMultiExecution,
      }, storage);
      expect(restaged?.receipt.assets).toHaveLength(3);
      expect(partialGetSpy).toHaveBeenCalled();
      const fetchedKeys = partialGetSpy.mock.calls.map(([, objectKey]) => objectKey);
      for (const cachedId of cachedSnapshotIds) {
        expect(fetchedKeys.every((key) => !key.includes(cachedId))).toBe(true);
      }
    } finally {
      partialGetSpy.mockRestore();
    }
  });
});
