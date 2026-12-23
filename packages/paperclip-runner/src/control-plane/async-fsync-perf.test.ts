import nodeFs, {
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
} from "node:fs";
import fsPromises from "node:fs/promises";
import { createServer } from "node:http";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { resolve } from "node:path";

import { describe, expect, it, vi } from "vitest";

import { RunnerLaunchPreparationStore } from "../live/runner-launch-preparation-store.js";
import {
  DurablePrpControlPlane,
  type DurablePrpCheckpoint,
} from "./durable-prp-control-plane.js";
import type { DurableRecoveryIdentity } from "./prp-transport-types.js";
import {
  atomicPrivateWriteAsync,
  syncParentDirectoryAsync,
} from "./staged-private-write.js";
import {
  authenticatePrpClient,
  makeStreamingEvent,
  makeTestIdentity,
  makeTestLaunchPreparation,
  receiveSecure,
  sendSecure,
  TEST_RUNNER_DIGEST,
  TEST_RUNNER_VERSION,
  type AuthenticatedClient,
} from "./test-helpers/prp-test-client.js";

describe("async fsync performance", () => {
  it("atomicPrivateWriteAsync and syncParentDirectoryAsync perform zero fsyncSync calls", async () => {
    const root = mkdtempSync(resolve(tmpdir(), "async-private-write-"));
    const fsyncSpy = vi.spyOn(nodeFs, "fsyncSync");
    syncBuiltinESMExports();
    try {
      const target = resolve(root, "state.json");
      await atomicPrivateWriteAsync(target, JSON.stringify({ ok: true }));
      expect(JSON.parse(readFileSync(target, "utf8"))).toEqual({ ok: true });
      if (process.platform !== "win32") {
        expect(statSync(target).mode & 0o777).toBe(0o600);
      }
      await syncParentDirectoryAsync(target);
      expect(fsyncSpy).not.toHaveBeenCalled();
    } finally {
      fsyncSpy.mockRestore();
      syncBuiltinESMExports();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("RunnerLaunchPreparationStore.saveAsync writes atomically with zero fsyncSync calls", async () => {
    const root = mkdtempSync(resolve(tmpdir(), "async-prep-store-"));
    const fsyncSpy = vi.spyOn(nodeFs, "fsyncSync");
    syncBuiltinESMExports();
    try {
      const store = new RunnerLaunchPreparationStore(root);
      const id = makeTestIdentity(1);
      const prep = makeTestLaunchPreparation(id);
      await store.saveAsync(prep.requirements, prep.prepared, id);
      expect(fsyncSpy).not.toHaveBeenCalled();
      expect(store.load(id)).toEqual(prep);
      if (process.platform !== "win32") {
        expect(statSync(resolve(root, "launch-preparation.json")).mode & 0o777).toBe(0o600);
      }
      await expect(
        store.saveAsync(
          prep.requirements,
          { ...prep.prepared, configurationId: "conflict" },
          id,
        ),
      ).rejects.toThrow("runner_prepared_launch_recovery_changed");
      await store.saveAsync(
        prep.requirements,
        { ...prep.prepared, configurationId: "replaced" },
        id,
        { replaceExisting: true },
      );
      expect(store.load(id)?.prepared.configurationId).toBe("replaced");
      expect(fsyncSpy).not.toHaveBeenCalled();
    } finally {
      fsyncSpy.mockRestore();
      syncBuiltinESMExports();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform === "win32")(
    "DurableCoreStore.commitEvent syncs parent directory asynchronously without fsyncSync",
    async () => {
      const root = mkdtempSync(resolve(tmpdir(), "async-commit-event-"));
      const id = makeTestIdentity(2);
      const core = new DurablePrpControlPlane({
        stateDirectory: root,
        identity: id,
        expectedRunnerVersion: TEST_RUNNER_VERSION,
        expectedRunnerDigest: TEST_RUNNER_DIGEST,
      });
      const http = createServer((_req, res) => res.end("ok"));
      let releaseDirSync!: () => void;
      const dirSyncBarrier = new Promise<void>((r) => {
        releaseDirSync = r;
      });
      let dirSyncEntered!: () => void;
      const dirSyncWaiting = new Promise<void>((r) => {
        dirSyncEntered = r;
      });
      const originalOpen = fsPromises.open;
      const openSpy = vi.spyOn(fsPromises, "open").mockImplementation(async (...args) => {
        const handle = await originalOpen(...args);
        if (String(args[0]) === root) {
          const origSync = handle.sync.bind(handle);
          handle.sync = async () => {
            dirSyncEntered();
            await dirSyncBarrier;
            await origSync();
          };
        }
        return handle;
      });
      let client: AuthenticatedClient | null = null;
      try {
        await core.start();
        await new Promise<void>((r) => http.listen(0, "127.0.0.1", r));
        client = await authenticatePrpClient(core, core.issueBootstrapTicket(), id);
        const fsyncSpy = vi.spyOn(nodeFs, "fsyncSync");
        syncBuiltinESMExports();
        try {
          sendSecure(client, makeStreamingEvent(id, 1));
          await dirSyncWaiting;
          const address = http.address() as { port: number };
          expect(await (await fetch(`http://127.0.0.1:${address.port}`)).text()).toBe("ok");
          expect(fsyncSpy).not.toHaveBeenCalled();
          expect(core.store.state.ackedSourceSeq).toBe(0);
          releaseDirSync();
          const ack = await receiveSecure(client);
          expect(ack).toMatchObject({ kind: "ack", payload: { ackedSourceSeq: 1 } });
          expect(core.store.state.ackedSourceSeq).toBe(1);
          expect(fsyncSpy).not.toHaveBeenCalled();
        } finally {
          fsyncSpy.mockRestore();
          syncBuiltinESMExports();
        }
      } finally {
        releaseDirSync();
        openSpy.mockRestore();
        client?.socket.destroy();
        http.close();
        await core.stop();
        await core.drainPendingConnectionProcessing();
        rmSync(root, { recursive: true, force: true });
      }
    },
  );

  it.skipIf(process.platform === "win32")(
    "absorbs concurrent save() during syncParentDirectoryAsync and fails closed on dir sync error",
    async () => {
      for (const failDirSync of [false, true]) {
        const root = mkdtempSync(resolve(tmpdir(), `async-commit-race-${failDirSync ? "err" : "save"}-`));
        const id = makeTestIdentity(failDirSync ? 5 : 4);
        const core = new DurablePrpControlPlane({
          stateDirectory: root,
          identity: id,
          expectedRunnerVersion: TEST_RUNNER_VERSION,
          expectedRunnerDigest: TEST_RUNNER_DIGEST,
        });
        let releaseDirSync!: () => void;
        const dirSyncBarrier = new Promise<void>((r) => {
          releaseDirSync = r;
        });
        let dirSyncEntered!: () => void;
        const dirSyncWaiting = new Promise<void>((r) => {
          dirSyncEntered = r;
        });
        let intercepted = false;
        const originalOpen = fsPromises.open;
        const openSpy = vi.spyOn(fsPromises, "open").mockImplementation(async (...args) => {
          const handle = await originalOpen(...args);
          if (!intercepted && String(args[0]) === root) {
            intercepted = true;
            const origSync = handle.sync.bind(handle);
            handle.sync = async () => {
              dirSyncEntered();
              await dirSyncBarrier;
              if (failDirSync) throw new Error("simulated_dir_sync_error");
              await origSync();
            };
          }
          return handle;
        });
        let client: AuthenticatedClient | null = null;
        try {
          await core.start();
          client = await authenticatePrpClient(core, core.issueBootstrapTicket(), id);
          sendSecure(client, makeStreamingEvent(id, 1));
          await dirSyncWaiting;
          if (!failDirSync) {
            core.queueCommand("session.snapshot", {}, "cmd_during_dir_sync");
            expect(core.store.state.ackedSourceSeq).toBe(1);
            expect(core.store.state.commands.some((c) => c.commandId === "cmd_during_dir_sync")).toBe(true);
          }
          releaseDirSync();
          if (failDirSync) {
            expect(await receiveSecure(client)).toBeNull();
            expect(() => core.queueCommand("session.snapshot", {})).toThrow("indeterminate");
          } else {
            const ack = await receiveSecure(client);
            expect(ack).toMatchObject({ kind: "ack", payload: { ackedSourceSeq: 1 } });
            expect(core.store.state.ackedSourceSeq).toBe(1);
          }
        } finally {
          releaseDirSync();
          openSpy.mockRestore();
          client?.socket.destroy();
          await core.stop();
          await core.drainPendingConnectionProcessing();
          rmSync(root, { recursive: true, force: true });
        }
      }
    },
  );

  it.skipIf(process.platform === "win32")(
    "preserves already-renamed event across concurrent welcome takeover during syncParentDirectoryAsync",
    async () => {
      const root = mkdtempSync(resolve(tmpdir(), "async-commit-takeover-"));
      const id = makeTestIdentity(6);
      const core = new DurablePrpControlPlane({
        stateDirectory: root,
        identity: id,
        expectedRunnerVersion: TEST_RUNNER_VERSION,
        expectedRunnerDigest: TEST_RUNNER_DIGEST,
      });
      let releaseDirSync!: () => void;
      const dirSyncBarrier = new Promise<void>((r) => {
        releaseDirSync = r;
      });
      let dirSyncEntered!: () => void;
      const dirSyncWaiting = new Promise<void>((r) => {
        dirSyncEntered = r;
      });
      let intercepted = false;
      const originalOpen = fsPromises.open;
      const openSpy = vi.spyOn(fsPromises, "open").mockImplementation(async (...args) => {
        const handle = await originalOpen(...args);
        if (!intercepted && String(args[0]) === root) {
          intercepted = true;
          const origSync = handle.sync.bind(handle);
          handle.sync = async () => {
            dirSyncEntered();
            await dirSyncBarrier;
            await origSync();
          };
        }
        return handle;
      });
      let firstClient: AuthenticatedClient | null = null;
      let secondClient: AuthenticatedClient | null = null;
      try {
        await core.start();
        const firstTicket = core.issueBootstrapTicket();
        const secondTicket = core.issueBootstrapTicket();
        firstClient = await authenticatePrpClient(core, firstTicket, id);
        sendSecure(firstClient, makeStreamingEvent(id, 1));
        await dirSyncWaiting;
        secondClient = await authenticatePrpClient(core, secondTicket, id);
        expect(core.store.state.ackedSourceSeq).toBe(1);
        expect(core.store.state.connectionCount).toBe(2);
        const persisted = JSON.parse(readFileSync(core.store.path, "utf8")) as {
          ackedSourceSeq: number;
          connectionCount: number;
        };
        expect(persisted.ackedSourceSeq).toBe(1);
        expect(persisted.connectionCount).toBe(2);
        releaseDirSync();
        await vi.waitFor(() => expect(core.store.state.ackedSourceSeq).toBe(1));
        sendSecure(secondClient, makeStreamingEvent(id, 2));
        expect(await receiveSecure(secondClient)).toMatchObject({
          kind: "ack",
          payload: { ackedSourceSeq: 2 },
        });
      } finally {
        releaseDirSync();
        openSpy.mockRestore();
        firstClient?.socket.destroy();
        secondClient?.socket.destroy();
        await core.stop();
        await core.drainPendingConnectionProcessing();
        rmSync(root, { recursive: true, force: true });
      }
    },
  );

  it("defers external marker until first flushCheckpoint succeeds and performs zero fsyncSync calls on marker write", async () => {
    const root = mkdtempSync(resolve(tmpdir(), "async-external-deferred-"));
    const id = makeTestIdentity(3);
    const prep = makeTestLaunchPreparation(id);
    const checkpoints: DurablePrpCheckpoint[] = [];
    let failFirstPersist = true;
    const core = new DurablePrpControlPlane({
      stateDirectory: root,
      identity: id,
      expectedRunnerVersion: TEST_RUNNER_VERSION,
      expectedRunnerDigest: TEST_RUNNER_DIGEST,
    });
    let reopenedBeforeFlush: DurablePrpControlPlane | null = null;
    try {
      core.persistPreparedLaunchConfiguration(id, prep.prepared.configurationId);
      core.persistRunAttachTemplate({ provider: prep.prepared.provider });
      core.queueCommand("run.prepare", { provider: prep.prepared.provider });
      core.queueCommand("session.open", { reuse: "same_session" });

      const fsyncSpy = vi.spyOn(nodeFs, "fsyncSync");
      syncBuiltinESMExports();
      try {
        core.setCheckpointPersistence(async (checkpoint) => {
          if (failFirstPersist) throw new Error("simulated_db_failure");
          checkpoints.push(checkpoint);
        });
        expect(fsyncSpy).not.toHaveBeenCalled();

        const preFlushState = JSON.parse(readFileSync(core.store.path, "utf8")) as {
          schema: string;
        };
        expect(preFlushState.schema).toBe("paperclip.runner.durable.control-plane-state.v2");

        await expect(core.flushCheckpoint()).rejects.toThrow("simulated_db_failure");
        expect(fsyncSpy).not.toHaveBeenCalled();
        const afterFailedFlushState = JSON.parse(readFileSync(core.store.path, "utf8")) as {
          schema: string;
        };
        expect(afterFailedFlushState.schema).toBe("paperclip.runner.durable.control-plane-state.v2");

        reopenedBeforeFlush = new DurablePrpControlPlane({
          stateDirectory: root,
          identity: id,
          expectedRunnerVersion: TEST_RUNNER_VERSION,
          expectedRunnerDigest: TEST_RUNNER_DIGEST,
        });
        expect(reopenedBeforeFlush.store.state.commands.length).toBeGreaterThanOrEqual(2);
        await reopenedBeforeFlush.stop();
        reopenedBeforeFlush = null;

        failFirstPersist = false;
        await core.flushCheckpoint();
        expect(fsyncSpy).not.toHaveBeenCalled();
        expect(checkpoints).toHaveLength(1);

        const marker = JSON.parse(readFileSync(core.store.path, "utf8")) as {
          schema: string;
          identity: DurableRecoveryIdentity;
        };
        expect(marker.schema).toBe("paperclip.runner.external-control-plane-state.v1");
        expect(marker.identity).toEqual(id);

        core.queueCommand("session.snapshot", {});
        await core.flushCheckpoint();
        expect(checkpoints).toHaveLength(2);
        expect(fsyncSpy).not.toHaveBeenCalled();

        expect(() => new DurablePrpControlPlane({
          stateDirectory: root,
          identity: id,
          expectedRunnerVersion: TEST_RUNNER_VERSION,
          expectedRunnerDigest: TEST_RUNNER_DIGEST,
        })).toThrow("Restore the external checkpoint before opening this controller.");
      } finally {
        fsyncSpy.mockRestore();
        syncBuiltinESMExports();
      }
    } finally {
      await reopenedBeforeFlush?.stop();
      await core.stop();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("performs zero fsyncSync calls across 30 concurrent sessions on saveAsync, flushCheckpoint, and hot event commits", async () => {
    const roots: string[] = [];
    const runBatch = async (asyncMode: boolean) => {
      const planes: DurablePrpControlPlane[] = [];
      const clients: AuthenticatedClient[] = [];
      const preparedSessions = Array.from({ length: 30 }, (_, idx) => {
        const root = mkdtempSync(resolve(tmpdir(), `async-batch-${asyncMode ? "async" : "sync"}-${idx}-`));
        roots.push(root);
        const id = makeTestIdentity(100 + idx);
        const prep = makeTestLaunchPreparation(id);
        return { root, id, prep };
      });
      const fsyncSpy = vi.spyOn(nodeFs, "fsyncSync");
      syncBuiltinESMExports();
      try {
        const sessions = await Promise.all(
          preparedSessions.map(async ({ root, id, prep }) => {
            const core = new DurablePrpControlPlane({
              stateDirectory: root,
              identity: id,
              expectedRunnerVersion: TEST_RUNNER_VERSION,
              expectedRunnerDigest: TEST_RUNNER_DIGEST,
            });
            planes.push(core);
            const store = new RunnerLaunchPreparationStore(root);
            if (!asyncMode) {
              store.save(prep.requirements, prep.prepared, id);
            }
            core.persistPreparedLaunchConfiguration(id, prep.prepared.configurationId);
            core.persistRunAttachTemplate({ provider: prep.prepared.provider });
            core.queueCommand("run.prepare", { provider: prep.prepared.provider });
            core.queueCommand("session.open", { reuse: "same_session" });
            if (asyncMode) {
              core.setCheckpointPersistence(async () => {});
            }
            await core.start();
            return { core, store, id, prep };
          }),
        );
        if (asyncMode) {
          fsyncSpy.mockClear();
        }
        await Promise.all(
          sessions.map(async ({ core, store, id, prep }) => {
            if (asyncMode) {
              await store.saveAsync(prep.requirements, prep.prepared, id);
              await core.flushCheckpoint();
            }
            const ticket = core.issueBootstrapTicket();
            const client = await authenticatePrpClient(core, ticket, id);
            clients.push(client);
            sendSecure(client, makeStreamingEvent(id, 1));
            const ack = await receiveSecure(client);
            expect(ack).toMatchObject({ kind: "ack", payload: { ackedSourceSeq: 1 } });
            core.queueCommand("session.snapshot", {});
            if (asyncMode) {
              await core.flushCheckpoint();
            }
          }),
        );
        return { fsyncSyncCalls: fsyncSpy.mock.calls.length };
      } finally {
        fsyncSpy.mockRestore();
        syncBuiltinESMExports();
        for (const client of clients) client.socket.destroy();
        await Promise.all(planes.map(async (core) => {
          await core.stop();
          await core.drainPendingConnectionProcessing();
        }));
      }
    };

    try {
      const legacy = await runBatch(false);
      const optimized = await runBatch(true);
      if (process.platform !== "win32") {
        expect(legacy.fsyncSyncCalls).toBeGreaterThanOrEqual(300);
      } else {
        expect(legacy.fsyncSyncCalls).toBeGreaterThanOrEqual(150);
      }
      expect(optimized.fsyncSyncCalls).toBe(0);
    } finally {
      for (const root of roots) {
        rmSync(root, { recursive: true, force: true });
      }
    }
  }, 30_000);
});
