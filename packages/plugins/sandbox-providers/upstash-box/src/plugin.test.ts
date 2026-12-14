import { createHash } from "node:crypto";
import { PluginEnvironmentCreationCleanupError, PluginEnvironmentRunnerIngressError, readEnvironmentCreationCleanupError, environmentResumeErrorData, isRetryableEnvironmentHttpStatus, readEnvironmentResumeErrorDiagnostic } from "@paperclipai/plugin-sdk";
import type { PluginEnvironmentSyncResult } from "@paperclipai/plugin-sdk";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const sdk = vi.hoisted(() => {
  class BoxError extends Error {
    statusCode?: number;

    constructor(message: string, statusCode?: number) {
      super(message);
      this.statusCode = statusCode;
    }
  }

  interface FakeSession {
    pid: number;
    cmd: string;
    cwd?: string;
    env: string[];
    written: string[];
    endStdin: ReturnType<typeof vi.fn>;
    write: ReturnType<typeof vi.fn>;
    terminate: ReturnType<typeof vi.fn>;
    close: ReturnType<typeof vi.fn>;
    kill: ReturnType<typeof vi.fn>;
    tty?: boolean;
    wait: () => Promise<number>;
    finish: (code: number) => void;
    onStdout?: (bytes: Uint8Array) => void;
    onStderr?: (bytes: Uint8Array) => void;
  }

  interface FakeBox {
    id: string;
    status: string;
    labels: string[];
    commands: string[];
    sessions: FakeSession[];
    getStatus: ReturnType<typeof vi.fn>;
    getPublicURL: ReturnType<typeof vi.fn>;
    deletePublicURL: ReturnType<typeof vi.fn>;
    workspaceRealpath?: string;
    pause: ReturnType<typeof vi.fn>;
    resume: ReturnType<typeof vi.fn>;
    delete: ReturnType<typeof vi.fn>;
    labelsApi: { list: ReturnType<typeof vi.fn> };
    exec: { command: ReturnType<typeof vi.fn>; session: ReturnType<typeof vi.fn> };
    /** Number of processes in the command's session, per check. */
    members: number[];
    /** Exit code of the session-member check (non-zero = check could not run). */
    membersExit: number;
    /** Session ID that `ps -o sid= -p <pid>` reports; defaults to the pid. */
    leaderSid?: number;
    /** When true, the session-member check never answers (a stalled control request). */
    membersHang?: boolean;
    /** Delivers the session-member check to the "server" this many ms late. */
    membersDelayMs?: number;
    /** When true, session.terminate does nothing (the server failed to end the process). */
    terminateNoop?: boolean;
    /** Behaviour of the next session: exit code, or "hang" until terminate. */
    nextSession: { code: number; stdout?: string; stderr?: string; hang?: boolean };
    /** Quick (plain exec) commands this box ran. */
    quickCommands: string[];
    /** Answers a quick command; defaults to exit 0 with no output. */
    quickPlan?: (command: string) => Promise<{ exitCode: number; stdout: string; stderr: string }>;
    /** Signal attempts that find no PID file yet (the command has not started). */
    pidFileMissing: number;
    /** When set, reading a quick command's PID file fails like a lost request. */
    pidLookupFails?: boolean;
  }

  const registry = new Map<string, FakeBox>();
  let counter = 0;

  function makeBox(id = `box-${++counter}`, labels: string[] = []): FakeBox {
    const box: FakeBox = {
      id,
      status: "idle",
      labels,
      commands: [],
      sessions: [],
      members: [],
      membersExit: 0,
      nextSession: { code: 0 },
      quickCommands: [],
      pidFileMissing: 0,
      getStatus: vi.fn(),
      pause: vi.fn(),
      getPublicURL: vi.fn(async (port: number) => ({ url: `https://${id}-${port}.preview.box.upstash.com`, port, token: `tok-${++tokens.count}` })),
      deletePublicURL: vi.fn(async (_port: number) => undefined),
      resume: vi.fn(),
      delete: vi.fn(),
      labelsApi: { list: vi.fn() },
      exec: { command: vi.fn(), session: vi.fn() },
    };
    box.getStatus.mockImplementation(async () => {
      if (box.status === "deleted") throw new BoxError("Box has been deleted", 404);
      return { status: box.status };
    });
    box.pause.mockImplementation(async () => { box.status = "paused"; });
    box.resume.mockImplementation(async () => { box.status = "idle"; });
    box.delete.mockImplementation(async () => { box.status = "deleted"; });
    box.labelsApi.list.mockImplementation(async () => [...box.labels]);
    box.exec.command.mockImplementation(async (command: string) => {
      box.commands.push(command);
      if (command.startsWith("mkdir -p /tmp/paperclip-exec || exit $?; setsid -w sh -c ")) {
        if (box.status === "paused") box.status = "idle";
        box.quickCommands.push(command);
        return box.quickPlan ? await box.quickPlan(command) : { exitCode: 0, stdout: "", stderr: "" };
      }
      if (command.startsWith("pid=$(cat ") && box.pidFileMissing > 0) {
        box.pidFileMissing--;
        return { exitCode: 3, stdout: "", stderr: "" };
      }
      if (/^\[ -e '\/tmp\/paperclip-exec\/[0-9a-f-]+\.pid' \] \|\| exit 3; cat /.test(command)) {
        if (box.pidLookupFails) throw new Error("fetch failed");
        return { exitCode: 0, stdout: "4242\n", stderr: "" };
      }
      if (box.status === "paused") box.status = "idle"; // a command resumes a paused box
      const workspace = /; realpath -- '([^']+)'/.exec(command);
      if (workspace) return { exitCode: 0, stdout: `${box.workspaceRealpath ?? workspace[1]}\n`, stderr: "" };
      if (command.startsWith("ps -o sid= -p ")) {
        const pid = Number(command.slice("ps -o sid= -p ".length));
        return { exitCode: 0, stdout: `${box.leaderSid ?? pid}\n`, stderr: "" };
      }
      if (command.includes("ps -e -o sid=")) {
        if (box.membersExit !== 0) return { exitCode: box.membersExit, stdout: "", stderr: "ps: not found" };
        const count = box.members.length > 1 ? box.members.shift()! : (box.members[0] ?? 0);
        return { exitCode: 0, stdout: `${count}\n`, stderr: "" };
      }
      return { exitCode: 0, stdout: "", stderr: "" };
    });
    box.exec.session.mockImplementation(async (options: {
      cmd: string; cwd?: string; env?: string[];
      onStdout?: (bytes: Uint8Array) => void; onStderr?: (bytes: Uint8Array) => void;
    }) => {
      const plan = box.nextSession;
      let resolveExit!: (code: number) => void;
      const exited = new Promise<number>((resolve) => { resolveExit = resolve; });
      const session: FakeSession = {
        pid: 40 + box.sessions.length,
        cmd: options.cmd,
        cwd: options.cwd,
        env: options.env ?? [],
        written: [],
        write: vi.fn((data: string) => { session.written.push(data); }),
        endStdin: vi.fn(),
        terminate: vi.fn(() => { if (!box.terminateNoop) resolveExit(143); }),
        close: vi.fn(),
        kill: vi.fn(),
        tty: (options as { tty?: boolean }).tty,
        wait: () => exited,
        finish: (code: number) => resolveExit(code),
        onStdout: options.onStdout,
        onStderr: options.onStderr,
      };
      box.sessions.push(session);
      if (!plan.hang) {
        queueMicrotask(() => {
          if (plan.stdout) options.onStdout?.(new TextEncoder().encode(plan.stdout));
          if (plan.stderr) options.onStderr?.(new TextEncoder().encode(plan.stderr));
          resolveExit(plan.code);
        });
      }
      return session;
    });
    registry.set(id, box);
    return box;
  }

  /** A late or stalled control request, as the SDK and server would see it. */
  function slowMembers(box: FakeBox, handleTimeoutMs: number | undefined): Promise<{ exitCode: number; stdout: string; stderr: string }> | null {
    if (!box.membersHang && box.membersDelayMs == null) return null;
    return new Promise((resolve, reject) => {
      let aborted = false;
      if (handleTimeoutMs != null) {
        setTimeout(() => { aborted = true; reject(new BoxError("Request timeout")); }, handleTimeoutMs);
      }
      if (box.membersDelayMs != null) {
        setTimeout(() => {
          if (aborted) return; // an aborted request never reaches the server
          if (box.status === "paused") box.status = "idle"; // delivery wakes a paused box
          resolve({ exitCode: 0, stdout: "0\n", stderr: "" });
        }, box.membersDelayMs);
      }
    });
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- a loose stand-in for the SDK's Box
  function asSdkBox(box: FakeBox, handleTimeoutMs?: number): any {
    const command = async (cmd: string) => {
      if (cmd.includes("ps -e -o sid=")) {
        const slow = slowMembers(box, handleTimeoutMs);
        if (slow) return await slow;
      }
      return await (box.exec.command as unknown as (c: string) => Promise<unknown>)(cmd);
    };
    return {
      get id() { return box.id; },
      getStatus: box.getStatus,
      pause: box.pause,
      resume: box.resume,
      delete: box.delete,
      labels: box.labelsApi,
      exec: { command, session: box.exec.session },
      getPublicURL: box.getPublicURL,
      deletePublicURL: box.deletePublicURL,
      snapshot: vi.fn(async ({ name }: { name: string }) => {
        const snapshot = { id: `snap-${snapshots.size + 1}`, name, box_id: box.id, size_bytes: 1234, status: snapshotStatus.value, created_at: 0 };
        snapshots.set(snapshot.id, snapshot);
        snapshotTaken.push(snapshot);
        return snapshot;
      }),
    };
  }

  const snapshots = new Map<string, { id: string; name: string; box_id: string }>();
  const snapshotTaken: Array<{ id: string; name: string; box_id: string }> = [];
  const snapshotStatus = { value: "ready" };
  const tokens = { count: 0 };
  const createCalls: Array<Record<string, unknown>> = [];
  const getCalls: Array<{ id: string; apiKey?: string }> = [];
  const snapshotCalls: Array<{ snapshot: string; options: Record<string, unknown> }> = [];
  const Box = {
    create: vi.fn(async (options: Record<string, unknown>) => {
      createCalls.push(options);
      return asSdkBox(makeBox(undefined, (options.labels as string[]) ?? []));
    }),
    fromSnapshot: vi.fn(async (snapshot: string, options: Record<string, unknown>) => {
      snapshotCalls.push({ snapshot, options });
      return asSdkBox(makeBox(undefined, (options.labels as string[]) ?? []));
    }),
    get: vi.fn(async (id: string, options?: { apiKey?: string; timeout?: number }) => {
      getCalls.push({ id, apiKey: options?.apiKey });
      const box = registry.get(id);
      if (!box || box.status === "deleted") throw new BoxError("Box not found", 404);
      return asSdkBox(box, options?.timeout);
    }),
    deleteSnapshots: vi.fn(async (options?: { snapshotIds?: string | string[] }) => {
      const ids = options?.snapshotIds === undefined ? [...snapshots.keys()] : [options.snapshotIds].flat();
      if (ids.length === 0) throw new BoxError("snapshotIds is empty", 400);
      let deleted = 0;
      for (const id of ids) if (snapshots.delete(id)) deleted++;
      return { deleted };
    }),
    list: vi.fn(async (options?: { label?: string }) =>
      [...registry.values()]
        .filter((box) => box.status !== "deleted" && (!options?.label || box.labels.includes(options.label)))
        .map((box) => ({ id: box.id, status: box.status, labels: [...box.labels] }))),
  };

  const ephemeralCalls: Array<Record<string, unknown>> = [];
  /** Seconds the fake backend adds to the requested ttl (a backend that overshoots). */
  const ephemeral = { overshootS: 0 };
  function makeEphemeral(options: Record<string, unknown>) {
    ephemeralCalls.push(options);
    const box = makeBox(undefined, (options.labels as string[]) ?? []);
    box.pause.mockImplementation(async () => { throw new BoxError("Ephemeral boxes cannot be paused", 400); });
    return { id: box.id, expiresAt: Math.floor(Date.now() / 1000) + (options.ttl as number) + ephemeral.overshootS };
  }
  const EphemeralBox = {
    create: vi.fn(async (options: Record<string, unknown>) => makeEphemeral(options)),
    fromSnapshot: vi.fn(async (snapshot: string, options: Record<string, unknown>) => makeEphemeral({ ...options, snapshot })),
  };

  return { snapshots, snapshotTaken, snapshotStatus, Box, BoxError, EphemeralBox, ephemeral, ephemeralCalls, registry, makeBox, createCalls, snapshotCalls, getCalls, asSdkBox };
});

vi.mock("@upstash/box", () => ({ Box: sdk.Box, BoxError: sdk.BoxError, EphemeralBox: sdk.EphemeralBox }));

const sync = vi.hoisted(() => ({
  syncIn: vi.fn(async (..._args: unknown[]): Promise<PluginEnvironmentSyncResult> => ({ operations: [] })),
  syncOut: vi.fn(async (..._args: unknown[]): Promise<PluginEnvironmentSyncResult> => ({ operations: [] })),
}));
vi.mock("./file-sync.js", async (original) => ({ ...(await original<typeof import("./file-sync.js")>()), ...sync }));

import plugin from "./plugin.js";
import { quickExec } from "./execute.js";

// Most suites below test the exec-session path; the quick path has its own suite.
beforeEach(() => { quickExec.enabled = false; });
import { CODEX_ACP_PACKAGE, CODEX_ACP_SHIM_PATH, locks, quarantineGenerations, RELEASE_DRAIN_MS, RESUME_LOCK_WAIT_MS, REVOKE_BUDGET_MS, REVOKE_SETTLE_WAIT_MS, workspaceCommand } from "./core.js";

/** Stand-in for the host's plugin state store, which outlives a worker. */
const stateStore = new Map<string, unknown>();
const stateKeyOf = (key: { scopeKind: string; scopeId?: string; namespace?: string; stateKey: string }) =>
  `${key.scopeKind}/${key.scopeId ?? ""}/${key.namespace ?? ""}/${key.stateKey}`;
const executionLog = vi.fn();

function fakeContext() {
  return {
    logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
    execution: { log: executionLog },
    state: {
      get: vi.fn(async (key: never) => stateStore.get(stateKeyOf(key)) ?? null),
      set: vi.fn(async (key: never, value: unknown) => { stateStore.set(stateKeyOf(key), value); }),
      delete: vi.fn(async (key: never) => { stateStore.delete(stateKeyOf(key)); }),
    },
  };
}

const hooks = plugin.definition;
const base = { driverKey: "upstash-box", companyId: "company-1", environmentId: "env-12345678abc" };
const config = { apiKey: "box_test_key", namePrefix: "paperclip", timeoutMs: 600_000, reuseLease: false };

const OWNER_LABEL = /^pc-[0-9a-f]{12}$/;

async function acquire(extra: Record<string, unknown> = {}, cfg: Record<string, unknown> = config) {
  return await hooks.onEnvironmentAcquireLease!({ ...base, config: cfg, runId: "run-12345678", ...extra });
}

function boxOf(lease: { providerLeaseId: string | null }) {
  return sdk.registry.get(lease.providerLeaseId!)!;
}

function execute(lease: { providerLeaseId: string | null; metadata?: Record<string, unknown> }, params: Record<string, unknown> = {}, cfg: Record<string, unknown> = config) {
  return hooks.onEnvironmentExecute!({ ...base, config: cfg, lease, command: "echo", args: ["hi"], ...params } as never);
}

/** Drive fake timers until the promise settles. */
async function settle<T>(promise: Promise<T>, stepMs = 500, maxSteps = 200): Promise<T> {
  let done = false;
  const tracked = promise.finally(() => { done = true; });
  tracked.catch(() => undefined); // observed below; keep it from counting as unhandled while timers run
  for (let i = 0; i < maxSteps && !done; i++) await vi.advanceTimersByTimeAsync(stepMs);
  return await tracked;
}

describe("Upstash Box sandbox provider plugin", () => {
  beforeEach(async () => {
    await hooks.setup!(fakeContext() as never);
    vi.useFakeTimers();
    sdk.createCalls.length = 0;
    sdk.getCalls.length = 0;
    sdk.snapshotCalls.length = 0;
    delete process.env.UPSTASH_BOX_API_KEY;
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("declares environment lifecycle handlers", () => {
    for (const name of [
      "onEnvironmentValidateConfig", "onEnvironmentProbe", "onEnvironmentAcquireLease", "onEnvironmentResumeLease",
      "onEnvironmentReleaseLease", "onEnvironmentStopLease", "onEnvironmentDestroyLease", "onEnvironmentInspectLease",
      "onEnvironmentRealizeWorkspace", "onEnvironmentExecute",
    ] as const) {
      expect(typeof hooks[name]).toBe("function");
    }
  });

  describe("config", () => {
    it("normalizes config", async () => {
      const defaults = await hooks.onEnvironmentValidateConfig!({ ...base, config: { apiKey: "key" } });
      expect(defaults.normalizedConfig?.reuseLease).toBe(true);
      const off = await hooks.onEnvironmentValidateConfig!({ ...base, config: { apiKey: "key", reuseLease: false } });
      expect(off.normalizedConfig?.reuseLease).toBe(false);
      const result = await hooks.onEnvironmentValidateConfig!({ ...base, config: { apiKey: " key ", namePrefix: "My Team!", reuseLease: true } });
      expect(result).toEqual({
        ok: true,
        normalizedConfig: { apiKey: "key", snapshot: null, size: "small", namePrefix: "my-team", timeoutMs: 3_600_000, reuseLease: true },
      });
    });

    it("rejects a timeoutMs that is not a number instead of silently using the default", async () => {
      const result = await hooks.onEnvironmentValidateConfig!({ ...base, config: { apiKey: "k", timeoutMs: "2h" } });
      expect(result.ok).toBe(false);
      expect(result.errors).toContain("timeoutMs must be a number of milliseconds.");
    });

    it("rejects an unknown size, an out-of-range timeout and a missing key", async () => {
      const result = await hooks.onEnvironmentValidateConfig!({ ...base, config: { size: "huge", timeoutMs: 0 } });
      expect(result.ok).toBe(false);
      expect(result.errors).toEqual([
        "timeoutMs must be between 1 and 86400000.",
        "size must be small, medium or large.",
        "Upstash Box environments require an API key in config or UPSTASH_BOX_API_KEY.",
      ]);
    });

    it("accepts the UPSTASH_BOX_API_KEY host fallback", async () => {
      process.env.UPSTASH_BOX_API_KEY = "box_host_key";
      const result = await hooks.onEnvironmentValidateConfig!({ ...base, config: {} });
      expect(result.ok).toBe(true);
    });
  });

  describe("acquire", () => {
    it("creates a labelled box, prepares the workspace and returns no expiry", async () => {
      const lease = await acquire();
      expect(sdk.createCalls[0]).toMatchObject({ apiKey: "box_test_key", runtime: "node", size: "small" });
      const labels = sdk.createCalls[0]!.labels as string[];
      expect(labels[0]).toBe("paperclip");
      expect(labels[1]).toMatch(OWNER_LABEL);
      await acquire();
      expect((sdk.createCalls[1]!.labels as string[])[1]).not.toBe(labels[1]); // unique per attempt
      expect(String(sdk.createCalls[0]!.name)).toMatch(/^paperclip-env12345-run12345-[0-9a-f]{4}$/);
      expect(boxOf(lease).commands).toContain(workspaceCommand("/workspace/home/paperclip"));
      const setup = workspaceCommand("/workspace/home/paperclip");
      // Codex: a placeholder installs the pinned codex-acp on first use, at the end of PATH,
      // and CODEX_PATH points it at the image's Codex unless the agent sets its own.
      expect(setup).toContain(CODEX_ACP_SHIM_PATH);
      expect(setup).toContain(CODEX_ACP_PACKAGE);
      expect(setup).toContain('PATH="$PATH:/home/boxuser/.local/share/paperclip/bin"');
      expect(setup).toContain('if [ -z "${CODEX_PATH:-}" ] && [ -x /opt/runner/bin/codex ]; then export CODEX_PATH=/opt/runner/bin/codex; fi');
      expect(lease.metadata).toMatchObject({ provider: "upstash-box", remoteCwd: "/workspace/home/paperclip", resumedLease: false });
      expect(lease.expiresAt).toBeUndefined();
    });

    it("starts from a snapshot with the configured size", async () => {
      await acquire({}, { ...config, snapshot: "snap-1", size: "large" });
      expect(sdk.snapshotCalls[0]).toMatchObject({ snapshot: "snap-1", options: { size: "large" } });
      expect(sdk.createCalls).toHaveLength(0);
    });

    it("deletes the box when workspace setup fails", async () => {
      sdk.Box.create.mockImplementationOnce(async (options: Record<string, unknown>) => {
        const box = sdk.makeBox(undefined, options.labels as string[]);
        box.exec.command.mockResolvedValueOnce({ exitCode: 1, stdout: "", stderr: "read-only" });
        return { get id() { return box.id; }, getStatus: box.getStatus, pause: box.pause, resume: box.resume, delete: box.delete, labels: box.labelsApi, exec: box.exec };
      });
      await expect(settle(acquire())).rejects.toThrow("read-only");
      const created = [...sdk.registry.values()].at(-1)!;
      expect(created.status).toBe("deleted");
    });

    it("hands the host the box when it cannot be deleted after a failed acquisition", async () => {
      sdk.Box.create.mockImplementationOnce(async (options: Record<string, unknown>) => {
        const box = sdk.makeBox(undefined, options.labels as string[]);
        box.exec.command.mockResolvedValueOnce({ exitCode: 1, stdout: "", stderr: "no disk" });
        box.delete.mockRejectedValue(new sdk.BoxError("upstream unavailable", 503));
        return { get id() { return box.id; }, getStatus: box.getStatus, pause: box.pause, resume: box.resume, delete: box.delete, labels: box.labelsApi, exec: box.exec };
      });
      const error = await settle(acquire()).catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(PluginEnvironmentCreationCleanupError);
      const cleanup = (error as PluginEnvironmentCreationCleanupError).cleanup;
      const created = [...sdk.registry.values()].at(-1)!;
      expect(cleanup).toMatchObject({ providerLeaseId: created.id, companyId: "company-1", environmentId: "env-12345678abc", runId: "run-12345678" });
      expect(cleanup.labels).toEqual({ "paperclip-owner": created.labels[1] });
      expect(created.labels[1]).toMatch(OWNER_LABEL);
      // The host persists the record only if it passes its own validator.
      expect(readEnvironmentCreationCleanupError(error)).toEqual(cleanup);
    });

    it("finds and deletes a box that the SDK created but then failed to report as ready", async () => {
      let orphan: ReturnType<typeof sdk.makeBox> | undefined;
      sdk.Box.create.mockImplementationOnce(async (options: Record<string, unknown>) => {
        orphan = sdk.makeBox(undefined, options.labels as string[]);
        orphan.status = "creating";
        throw new sdk.BoxError("Box creation timed out");
      });
      await expect(settle(acquire())).rejects.toThrow("Box creation timed out");
      expect(orphan!.delete).toHaveBeenCalled();
      expect(orphan!.status).toBe("deleted");
    });

    it("hands the host a box the SDK created but that could not be deleted after creation failed", async () => {
      let orphan: ReturnType<typeof sdk.makeBox> | undefined;
      sdk.Box.create.mockImplementationOnce(async (options: Record<string, unknown>) => {
        orphan = sdk.makeBox(undefined, options.labels as string[]);
        orphan.delete.mockRejectedValue(new sdk.BoxError("upstream unavailable", 503));
        throw new sdk.BoxError("Box creation failed");
      });
      const error = await settle(acquire()).catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(PluginEnvironmentCreationCleanupError);
      expect((error as PluginEnvironmentCreationCleanupError).cleanup.providerLeaseId).toBe(orphan!.id);
      expect(readEnvironmentCreationCleanupError(error)).not.toBeNull();
    });

    it("destroys a failed creation the host hands back only when the owner label matches", async () => {
      const box = sdk.makeBox(undefined, ["paperclip", "pc-aaaaaaaaaaaa"]);
      const fingerprint = createHash("sha256").update("box_test_key").digest("hex");
      const cleanup = (owner: string) => ({
        providerLeaseId: box.id, companyId: "company-1", environmentId: "env-12345678abc", runId: "run-1",
        attemptId: "attempt-1", accountFingerprint: fingerprint, labels: { "paperclip-owner": owner },
      });
      await expect(hooks.onEnvironmentDestroyLease!({ ...base, config, providerLeaseId: box.id, leaseMetadata: { failedCreateCleanup: cleanup("pc-bbbbbbbbbbbb") } }))
        .rejects.toThrow("does not match");
      expect(box.delete).not.toHaveBeenCalled();
      const receipt = await settle(hooks.onEnvironmentDestroyLease!({ ...base, config, providerLeaseId: box.id, leaseMetadata: { failedCreateCleanup: cleanup("pc-aaaaaaaaaaaa") } }));
      expect(receipt).toEqual({ providerLeaseId: box.id, state: "destroyed" });
    });
  });

  describe("execute", () => {
    it("runs in a session with quoted args, per-command env, cwd and stdin", async () => {
      const lease = await acquire();
      const box = boxOf(lease);
      box.nextSession = { code: 0, stdout: "out", stderr: "err" };
      const result = await settle(execute(lease, { command: "sh", args: ["-c", "it's"], env: { FOO: "a b" }, cwd: "/work", stdin: "IN", timeoutMs: 30_000 }));
      const session = box.sessions[0]!;
      expect(session.cmd).toBe(`'sh' '-c' 'it'"'"'s'`);
      expect(session.env).toEqual(["FOO=a b", "NPM_CONFIG_PREFIX=/home/boxuser/.local"]);
      expect(session.cwd).toBe("/work");
      expect(session.written).toEqual(["IN"]);
      expect(session.endStdin).toHaveBeenCalled();
      expect(result).toEqual({ exitCode: 0, signal: null, timedOut: false, stdout: "out", stderr: "err" });
      expect(session.terminate).not.toHaveBeenCalled();
    });

    it("defaults the cwd to the lease workspace", async () => {
      const lease = await acquire();
      await settle(execute(lease));
      expect(boxOf(lease).sessions[0]!.cwd).toBe("/workspace/home/paperclip");
    });

    it("keeps a command's own npm prefix", async () => {
      const lease = await acquire();
      await settle(execute(lease, { env: { npm_config_prefix: "/opt/npm" } }));
      expect(boxOf(lease).sessions[0]!.env).toEqual(["npm_config_prefix=/opt/npm"]);
    });

    it("rejects an invalid env key", async () => {
      const lease = await acquire();
      await expect(settle(execute(lease, { env: { "BAD-KEY": "x" } }))).rejects.toThrow("Invalid sandbox environment variable key: BAD-KEY");
    });

    it("does not fire a deadline longer than Node's timer limit immediately", async () => {
      const lease = await acquire();
      const box = boxOf(lease);
      box.nextSession = { code: 0, hang: true };
      const pending = execute(lease, { commandTimeoutMs: 30 * 24 * 60 * 60 * 1000 });
      await vi.advanceTimersByTimeAsync(5_000);
      expect(box.sessions[0]!.terminate).not.toHaveBeenCalled();
      box.sessions[0]!.finish(0);
      expect(await settle(pending)).toMatchObject({ exitCode: 0, timedOut: false });
    });

    it("reports SIGKILL when the tree had to be killed after the deadline", async () => {
      const lease = await acquire();
      const box = boxOf(lease);
      box.nextSession = { code: 0, hang: true };
      box.members = [1, 1, 1, 1, 1, 1, 0];
      expect(await settle(execute(lease, { commandTimeoutMs: 1_000 }))).toMatchObject({ timedOut: true, signal: "SIGKILL" });
    });

    it("fails closed when the session-member check cannot run", async () => {
      const lease = await acquire();
      const box = boxOf(lease);
      box.nextSession = { code: 0, hang: true };
      box.membersExit = 97;
      await expect(settle(execute(lease, { commandTimeoutMs: 1_000 }))).rejects.toThrow("the box was paused");
      expect(box.pause).toHaveBeenCalled();
    });

    it("fails closed when the command's shell is not a session leader", async () => {
      const lease = await acquire();
      const box = boxOf(lease);
      box.leaderSid = 1;
      box.nextSession = { code: 0, hang: true };
      await expect(settle(execute(lease, { timeoutMs: 30_000 }))).rejects.toThrow("not a session leader");
      expect(box.sessions[0]!.terminate).toHaveBeenCalled();
    });

    it("terminates the tree on the command deadline and reports a timeout", async () => {
      const lease = await acquire();
      const box = boxOf(lease);
      box.nextSession = { code: 0, hang: true };
      const result = await settle(execute(lease, { commandTimeoutMs: 3_000 }));
      expect(box.sessions[0]!.terminate).toHaveBeenCalledWith(2_000);
      expect(result).toMatchObject({ exitCode: null, signal: "SIGTERM", timedOut: true });
      expect(result.stderr).toContain("timed out after 3000ms");
    });

    it("treats commandTimeoutMs 0 as no deadline", async () => {
      const lease = await acquire();
      const box = boxOf(lease);
      box.nextSession = { code: 0, hang: true };
      const pending = execute(lease, { commandTimeoutMs: 0, timeoutMs: 1_000 }, { ...config, timeoutMs: 1_000 });
      await vi.advanceTimersByTimeAsync(120_000);
      expect(box.sessions[0]!.terminate).not.toHaveBeenCalled();
      box.sessions[0]!.finish(0);
      expect(await settle(pending)).toMatchObject({ exitCode: 0, timedOut: false });
    });

    it("falls back to a positive timeoutMs, then to the configured default", async () => {
      const lease = await acquire();
      const box = boxOf(lease);
      box.nextSession = { code: 0, hang: true };
      expect(await settle(execute(lease, { timeoutMs: 2_000 }))).toMatchObject({ timedOut: true });
      box.nextSession = { code: 0, hang: true };
      expect(await settle(execute(lease, { timeoutMs: 0 }, { ...config, timeoutMs: 4_000 }))).toMatchObject({ timedOut: true });
    });

    it.each([124, 137, 143])("reports exit %i from the command itself, not as a timeout", async (code) => {
      const lease = await acquire();
      boxOf(lease).nextSession = { code };
      expect(await settle(execute(lease, { timeoutMs: 30_000 }))).toMatchObject({ exitCode: code, timedOut: false, signal: null });
    });

    it("leaves background processes running after a normal exit", async () => {
      // Paperclip starts its callback bridge with `nohup … &` and uses it from later commands.
      const lease = await acquire();
      const box = boxOf(lease);
      box.members = [2];
      const result = await settle(execute(lease, { timeoutMs: 30_000 }));
      expect(result.exitCode).toBe(0);
      expect(box.commands.some((command) => command.startsWith("pkill") || command.includes("ps -e -o sid="))).toBe(false);
    });

    it("after a deadline, waits out the grace before SIGKILL", async () => {
      const lease = await acquire();
      const box = boxOf(lease);
      box.nextSession = { code: 0, hang: true };
      box.members = [1, 1, 1, 1, 1, 1, 0];
      await settle(execute(lease, { commandTimeoutMs: 1_000 }));
      const psChecksBeforeKill = box.commands.slice(0, box.commands.indexOf("pkill -KILL -s 40 || true"))
        .filter((command) => command.includes("ps -e -o sid="));
      expect(psChecksBeforeKill.length).toBeGreaterThan(1);
    });

    it("pauses the whole box before throwing when the tree outlives the hard cap", async () => {
      const lease = await acquire();
      const box = boxOf(lease);
      box.nextSession = { code: 0, hang: true };
      box.members = [1];
      await expect(settle(execute(lease, { commandTimeoutMs: 1_000 }))).rejects.toThrow("the box was paused");
      expect(box.pause).toHaveBeenCalled();
    });

    it("refuses further commands, including the export, when the pause fails, until a release confirms", async () => {
      const lease = await acquire();
      const box = boxOf(lease);
      box.nextSession = { code: 0, hang: true };
      box.members = [1];
      box.pause.mockRejectedValueOnce(new sdk.BoxError("pause failed", 500));
      await expect(settle(execute(lease, { commandTimeoutMs: 1_000 }))).rejects.toThrow("could not be paused");
      expect(box.delete).not.toHaveBeenCalled();
      await expect(settle(execute(lease, { command: "tar", args: ["-c", "."] }))).rejects.toThrow("marked unsafe");
      expect(box.sessions).toHaveLength(1);
      expect(await settle(hooks.onEnvironmentStopLease!({ ...base, config, providerLeaseId: box.id }))).toMatchObject({ state: "stopped" });
      box.members = [0];
      box.nextSession = { code: 0 };
      await hooks.onEnvironmentResumeLease!({ ...base, config, providerLeaseId: box.id, leaseMetadata: lease.metadata });
      expect(await settle(execute(lease, { timeoutMs: 30_000 }))).toMatchObject({ exitCode: 0 });
    });

    it("marks the box unsafe when the pause does not answer", async () => {
      const lease = await acquire();
      const box = boxOf(lease);
      box.nextSession = { code: 0, hang: true };
      box.members = [1];
      box.pause.mockImplementation(() => new Promise(() => undefined));
      await expect(settle(execute(lease, { commandTimeoutMs: 1_000 }))).rejects.toThrow("could not be paused");
      await expect(settle(execute(lease))).rejects.toThrow("marked unsafe");
      expect(box.delete).not.toHaveBeenCalled();
    });

    it("never deletes a retained box when a cancelling release cannot end the command safely", async () => {
      const lease = await acquire();
      const box = boxOf(lease);
      box.nextSession = { code: 0, hang: true };
      box.members = [1];
      box.pause.mockRejectedValue(new sdk.BoxError("pause failed", 500));
      const running = execute(lease, { commandTimeoutMs: 0 });
      running.catch(() => undefined);
      await vi.advanceTimersByTimeAsync(10);
      const releasing = hooks.onEnvironmentReleaseLease!({
        ...base, config, providerLeaseId: box.id, resourceDisposition: "stop_and_retain", cancelActiveWork: true,
      });
      releasing.catch(() => undefined);
      await expect(settle(running)).rejects.toThrow("could not be paused");
      await expect(settle(releasing)).rejects.toThrow("pause failed");
      expect(box.delete).not.toHaveBeenCalled();
      expect(box.status).not.toBe("deleted");
    });

    it("cancels an Execute admitted just before a cancelling release, before its first await", async () => {
      const lease = await acquire();
      const box = boxOf(lease);
      box.nextSession = { code: 0, hang: true };
      const running = execute(lease, { commandTimeoutMs: 0 });
      running.catch(() => undefined);
      const stopping = hooks.onEnvironmentStopLease!({ ...base, config, providerLeaseId: box.id, cancelActiveWork: true });
      await expect(settle(running)).rejects.toThrow("was released while the command was running");
      expect(await settle(stopping)).toMatchObject({ state: "stopped" });
      expect(box.sessions.every((session) => session.terminate.mock.calls.length > 0)).toBe(true);
      expect(box.status).toBe("paused");
    });

    it("waits for a running command before a release pauses the box", async () => {
      const lease = await acquire({}, { ...config, reuseLease: true });
      const box = boxOf(lease);
      box.nextSession = { code: 0, hang: true };
      const running = execute(lease, { timeoutMs: 30_000 }, { ...config, reuseLease: true });
      await vi.advanceTimersByTimeAsync(10);
      const release = hooks.onEnvironmentReleaseLease!({ ...base, config: { ...config, reuseLease: true }, providerLeaseId: box.id });
      let released = false;
      release.then(() => { released = true; }, () => undefined);
      await vi.advanceTimersByTimeAsync(5_000);
      expect(released).toBe(false);
      expect(box.pause).not.toHaveBeenCalled();
      box.sessions[0]!.finish(0);
      expect(await settle(running)).toMatchObject({ exitCode: 0 });
      expect(await settle(release)).toEqual({ providerLeaseId: box.id, state: "stopped" });
      expect(box.status).toBe("paused");
    });

    it("ends the command before pausing when a release sets cancelActiveWork", async () => {
      const lease = await acquire({}, { ...config, reuseLease: true });
      const box = boxOf(lease);
      box.nextSession = { code: 0, hang: true };
      const running = execute(lease, { timeoutMs: 30_000 }, { ...config, reuseLease: true });
      running.catch(() => undefined);
      await vi.advanceTimersByTimeAsync(10);
      const release = hooks.onEnvironmentReleaseLease!({ ...base, config: { ...config, reuseLease: true }, providerLeaseId: box.id, cancelActiveWork: true });
      await expect(settle(running)).rejects.toThrow("was released while the command was running");
      expect(box.sessions[0]!.terminate).toHaveBeenCalledWith(0);
      expect(await settle(release)).toEqual({ providerLeaseId: box.id, state: "stopped" });
      expect(box.status).toBe("paused");
    });

    it("gives a running command the drain window, then ends it, when a release does not cancel", async () => {
      const lease = await acquire({}, { ...config, reuseLease: true });
      const box = boxOf(lease);
      box.nextSession = { code: 0, hang: true };
      // A leftover long-lived command, like an ACP wrapper whose shutdown was lost.
      const running = execute(lease, { timeoutMs: 4 * 60 * 60_000 }, { ...config, reuseLease: true });
      running.catch(() => undefined);
      await vi.advanceTimersByTimeAsync(10);
      const release = hooks.onEnvironmentReleaseLease!({ ...base, config: { ...config, reuseLease: true }, providerLeaseId: box.id });
      const state = pending(release);
      await vi.advanceTimersByTimeAsync(RELEASE_DRAIN_MS - 1_000);
      expect(state.settled).toBe(false);
      expect(box.sessions[0]!.terminate).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1_000);
      await expect(settle(running)).rejects.toThrow("was released while the command was running");
      expect(box.sessions[0]!.terminate).toHaveBeenCalledWith(0);
      expect(await settle(release)).toEqual({ providerLeaseId: box.id, state: "stopped" });
      expect(box.status).toBe("paused");
    });

    it("lets a command that finishes inside the drain window keep its result", async () => {
      const lease = await acquire({}, { ...config, reuseLease: true });
      const box = boxOf(lease);
      box.nextSession = { code: 0, hang: true };
      const running = execute(lease, { timeoutMs: 60_000 }, { ...config, reuseLease: true });
      await vi.advanceTimersByTimeAsync(10);
      const release = hooks.onEnvironmentReleaseLease!({ ...base, config: { ...config, reuseLease: true }, providerLeaseId: box.id });
      await vi.advanceTimersByTimeAsync(3_000);
      box.sessions[0]!.finish(7);
      expect(await settle(running)).toMatchObject({ exitCode: 7 });
      expect(box.sessions[0]!.terminate).not.toHaveBeenCalled();
      expect(await settle(release)).toEqual({ providerLeaseId: box.id, state: "stopped" });
    });

    it("uses the current API key, not the one a box was first fetched with", async () => {
      const lease = await acquire();
      const box = boxOf(lease);
      await settle(execute(lease, {}, { ...config, apiKey: "box_rotated_key" }));
      expect(sdk.getCalls).toContainEqual({ id: box.id, apiKey: "box_rotated_key" });
    });

    it("enforces the hard cap even when terminate never ends the main process", async () => {
      const lease = await acquire();
      const box = boxOf(lease);
      box.nextSession = { code: 0, hang: true };
      box.terminateNoop = true;
      const pending = execute(lease, { commandTimeoutMs: 1_000 });
      pending.catch(() => undefined);
      await vi.advanceTimersByTimeAsync(20_000);
      await expect(settle(pending)).rejects.toThrow("the box was paused");
      expect(box.pause).toHaveBeenCalled();
      expect(box.sessions[0]!.close).toHaveBeenCalled();
    });

    it("keeps the hard cap through verification when a control request stalls", async () => {
      const lease = await acquire();
      const box = boxOf(lease);
      box.nextSession = { code: 0, hang: true };
      box.membersHang = true;
      const pending = execute(lease, { commandTimeoutMs: 1_000 });
      pending.catch(() => undefined);
      await vi.advanceTimersByTimeAsync(30_000);
      await expect(settle(pending)).rejects.toThrow("the box was paused");
      expect(box.pause).toHaveBeenCalled();
      expect(box.status).toBe("paused");
    });

    it("does not pause the box while an older control request can still reach it and wake it", async () => {
      const lease = await acquire();
      const box = boxOf(lease);
      box.nextSession = { code: 0, hang: true };
      box.membersDelayMs = 8_000; // arrives after the 5 s control wrapper gives up
      const pending = execute(lease, { commandTimeoutMs: 1_000 });
      pending.catch(() => undefined);
      await vi.advanceTimersByTimeAsync(60_000);
      await expect(settle(pending)).rejects.toThrow();
      await vi.advanceTimersByTimeAsync(60_000);
      expect(box.status).toBe("paused");
    });

    it("runs overlapping stops one at a time, and refuses commands afterwards until a resume", async () => {
      const lease = await acquire({}, { ...config, reuseLease: true });
      const box = boxOf(lease);
      const gates: Array<() => void> = [];
      box.pause.mockImplementation(() => new Promise<void>((resolve) => { gates.push(() => { box.status = "paused"; resolve(); }); }));
      const stop = () => hooks.onEnvironmentStopLease!({ ...base, config, providerLeaseId: box.id });
      const a = stop();
      const b = stop();
      await vi.advanceTimersByTimeAsync(10);
      expect(gates).toHaveLength(1);
      gates[0]!();
      expect(await settle(a)).toMatchObject({ state: "stopped" });
      expect(await settle(b)).toMatchObject({ state: "stopped" });
      expect(gates).toHaveLength(1);
      await expect(settle(execute(lease, { timeoutMs: 30_000 }))).rejects.toThrow(`Upstash Box ${box.id} was stopped`);
      expect(box.status).toBe("paused");
      await hooks.onEnvironmentResumeLease!({ ...base, config, providerLeaseId: box.id, leaseMetadata: lease.metadata });
      expect(await settle(execute(lease, { timeoutMs: 30_000 }))).toMatchObject({ exitCode: 0 });
    });

    it("keeps the lease closed when a resume fails, so later work cannot wake the box", async () => {
      const lease = await acquire({}, { ...config, reuseLease: true });
      const box = boxOf(lease);
      expect(await settle(hooks.onEnvironmentStopLease!({ ...base, config, providerLeaseId: box.id }))).toMatchObject({ state: "stopped" });
      box.resume.mockRejectedValueOnce(new sdk.BoxError("resume failed", 500));
      await expect(settle(hooks.onEnvironmentResumeLease!({ ...base, config, providerLeaseId: box.id, leaseMetadata: lease.metadata }))).rejects.toThrow();
      box.resume.mockClear();
      await expect(settle(execute(lease, { timeoutMs: 30_000 }))).rejects.toThrow(`Upstash Box ${box.id} was stopped`);
      await expect(settle(hooks.onEnvironmentRealizeWorkspace!({ ...base, config, lease, workspace: {} } as never))).rejects.toThrow(`Upstash Box ${box.id} was stopped`);
      expect(box.resume).not.toHaveBeenCalled();
      expect(box.status).toBe("paused");
      // A resume that succeeds admits work again.
      await settle(hooks.onEnvironmentResumeLease!({ ...base, config, providerLeaseId: box.id, leaseMetadata: lease.metadata }));
      expect(await settle(execute(lease, { timeoutMs: 30_000 }))).toMatchObject({ exitCode: 0 });
    });

    it("pauses the box again when a resume woke it and then failed", async () => {
      const lease = await acquire({}, { ...config, reuseLease: true });
      const box = boxOf(lease);
      expect(await settle(hooks.onEnvironmentStopLease!({ ...base, config, providerLeaseId: box.id }))).toMatchObject({ state: "stopped" });
      const original = box.exec.command.getMockImplementation()! as (command: string) => Promise<unknown>;
      box.exec.command.mockImplementation(async (command: string) =>
        command.startsWith("mkdir -p") ? { exitCode: 1, stdout: "", stderr: "disk full" } : original(command));
      await expect(settle(hooks.onEnvironmentResumeLease!({ ...base, config, providerLeaseId: box.id, leaseMetadata: lease.metadata }))).rejects.toThrow("disk full");
      expect(box.resume).toHaveBeenCalledOnce();
      expect(box.pause).toHaveBeenCalledTimes(2); // the stop, then the failed resume's repair
      expect(box.status).toBe("paused");
      await expect(settle(execute(lease, { timeoutMs: 30_000 }))).rejects.toThrow(`Upstash Box ${box.id} was stopped`);
    });

    it("never leaves a box it woke running when the box paused itself between status reads", async () => {
      const lease = await acquire({}, { ...config, reuseLease: true });
      const box = boxOf(lease);
      // Reads during the resume: idle, idle, and from then on paused, as if Box
      // auto-paused the box right after the second read.
      let reads = 0;
      box.getStatus.mockImplementation(async () => {
        reads += 1;
        if (reads <= 2) return { status: "idle" };
        box.status = "paused";
        return { status: "paused" };
      });
      const original = box.exec.command.getMockImplementation()! as (command: string) => Promise<unknown>;
      box.exec.command.mockImplementation(async (command: string) =>
        command.startsWith("mkdir -p") ? { exitCode: 1, stdout: "", stderr: "disk full" } : original(command));
      await expect(settle(hooks.onEnvironmentResumeLease!({ ...base, config, providerLeaseId: box.id, leaseMetadata: lease.metadata }))).rejects.toThrow("disk full");
      // Every wake the provider sent is matched by a pause.
      expect(box.pause.mock.calls.length).toBeGreaterThanOrEqual(box.resume.mock.calls.length);
    });

    it("pauses again when the wake request failed but may have woken the box", async () => {
      const lease = await acquire({}, { ...config, reuseLease: true });
      const box = boxOf(lease);
      box.status = "paused";
      box.resume.mockImplementationOnce(async () => { box.status = "idle"; throw new sdk.BoxError("connection reset", 502); });
      await expect(settle(hooks.onEnvironmentResumeLease!({ ...base, config, providerLeaseId: box.id, leaseMetadata: lease.metadata }))).rejects.toThrow("connection reset");
      expect(box.pause).toHaveBeenCalledOnce();
      expect(box.status).toBe("paused");
    });

    it("pauses a stopped lease's box again after a failed resume, whatever woke it", async () => {
      const lease = await acquire({}, { ...config, reuseLease: true });
      const box = boxOf(lease);
      expect(await settle(hooks.onEnvironmentStopLease!({ ...base, config, providerLeaseId: box.id }))).toMatchObject({ state: "stopped" });
      // Box reads idle (a stale read), so no wake is sent, but the setup
      // command wakes the paused box implicitly before it fails.
      // (Two reads: Resume's expired/error check, then the wake decision.)
      box.getStatus.mockResolvedValueOnce({ status: "idle" }).mockResolvedValueOnce({ status: "idle" });
      const original = box.exec.command.getMockImplementation()! as (command: string) => Promise<unknown>;
      box.exec.command.mockImplementation(async (command: string) => {
        if (!command.startsWith("mkdir -p")) return original(command);
        box.status = "idle";
        return { exitCode: 1, stdout: "", stderr: "disk full" };
      });
      await expect(settle(hooks.onEnvironmentResumeLease!({ ...base, config, providerLeaseId: box.id, leaseMetadata: lease.metadata }))).rejects.toThrow("disk full");
      expect(box.resume).not.toHaveBeenCalled();
      expect(box.pause).toHaveBeenCalledTimes(2);
      expect(box.status).toBe("paused");
    });

    it("leaves a box that was already running as it was when a resume fails", async () => {
      const lease = await acquire({}, { ...config, reuseLease: true });
      const box = boxOf(lease);
      const original = box.exec.command.getMockImplementation()! as (command: string) => Promise<unknown>;
      box.exec.command.mockImplementation(async (command: string) =>
        command.startsWith("mkdir -p") ? { exitCode: 1, stdout: "", stderr: "disk full" } : original(command));
      await expect(settle(hooks.onEnvironmentResumeLease!({ ...base, config, providerLeaseId: box.id, leaseMetadata: lease.metadata }))).rejects.toThrow("disk full");
      expect(box.pause).not.toHaveBeenCalled();
    });

    it("lets a resume wait for running work rather than cancel it", async () => {
      const lease = await acquire({}, { ...config, reuseLease: true });
      const box = boxOf(lease);
      box.nextSession = { code: 0, hang: true };
      const running = execute(lease, { timeoutMs: 120_000 });
      await vi.advanceTimersByTimeAsync(10);
      const resuming = hooks.onEnvironmentResumeLease!({ ...base, config, providerLeaseId: box.id, leaseMetadata: lease.metadata });
      const state = pending(resuming);
      await vi.advanceTimersByTimeAsync(RESUME_LOCK_WAIT_MS - 5_000);
      expect(state.settled).toBe(false);
      expect(box.sessions[0]!.terminate).not.toHaveBeenCalled();
      box.sessions[0]!.finish(0);
      expect(await settle(running)).toMatchObject({ exitCode: 0 });
      expect(await settle(resuming)).toMatchObject({ providerLeaseId: box.id });
    });

    it("withdraws a resume that waited too long, without holding up later work or touching the running command", async () => {
      const lease = await acquire({}, { ...config, reuseLease: true });
      const box = boxOf(lease);
      box.nextSession = { code: 0, hang: true };
      const running = execute(lease, { timeoutMs: 600_000 });
      await vi.advanceTimersByTimeAsync(10);
      const resuming = hooks.onEnvironmentResumeLease!({ ...base, config, providerLeaseId: box.id, leaseMetadata: lease.metadata });
      resuming.catch(() => undefined);
      expect(RESUME_LOCK_WAIT_MS).toBe(10_000);
      await vi.advanceTimersByTimeAsync(RESUME_LOCK_WAIT_MS);
      await expect(resuming).rejects.toThrow(/busy/);
      // Across the worker boundary, the busy refusal is one Paperclip retries.
      const refusal = await resuming.catch((error: unknown) => error);
      const wire = JSON.parse(JSON.stringify({ data: environmentResumeErrorData(refusal) }));
      expect(isRetryableEnvironmentHttpStatus(readEnvironmentResumeErrorDiagnostic(wire)?.httpStatus)).toBe(true);
      // A later command starts at once.
      box.nextSession = { code: 0 };
      expect(await settle(execute(lease, { timeoutMs: 30_000 }))).toMatchObject({ exitCode: 0 });
      // The withdrawn resume never runs its setup once the first command ends.
      const setupsBefore = box.commands.filter((command) => command.startsWith("mkdir -p")).length;
      expect(box.sessions[0]!.terminate).not.toHaveBeenCalled();
      box.sessions[0]!.finish(0);
      expect(await settle(running)).toMatchObject({ exitCode: 0 });
      await vi.advanceTimersByTimeAsync(1_000);
      expect(box.commands.filter((command) => command.startsWith("mkdir -p")).length).toBe(setupsBefore);
    });

    it("fails a resume of a lease without a complete workspace pin before waking the box", async () => {
      const lease = await acquire({}, { ...config, reuseLease: true });
      const box = boxOf(lease);
      expect(await settle(hooks.onEnvironmentStopLease!({ ...base, config, providerLeaseId: box.id }))).toMatchObject({ state: "stopped" });
      const { workspaceRoot: _root, ...legacy } = lease.metadata as Record<string, unknown>;
      await expect(settle(hooks.onEnvironmentResumeLease!({ ...base, config, providerLeaseId: box.id, leaseMetadata: legacy }))).rejects.toThrow(/no workspace pin/);
      expect(box.resume).not.toHaveBeenCalled();
      expect(box.status).toBe("paused");
    });

    it("fails an acquisition, deleting its box, when the workspace's real path cannot be determined", async () => {
      sdk.Box.create.mockImplementationOnce(async (options: Record<string, unknown>) => {
        const box = sdk.makeBox(undefined, options.labels as string[]);
        const original = box.exec.command.getMockImplementation()! as (command: string) => Promise<unknown>;
        box.exec.command.mockImplementation(async (command: string) =>
          command.startsWith("mkdir -p") ? { exitCode: 0, stdout: "", stderr: "" } : original(command));
        return box;
      });
      await expect(settle(acquire())).rejects.toThrow(/real path/);
      expect([...sdk.registry.values()].at(-1)!.status).toBe("deleted");
    });

    it("does not let a command queued behind a stop wake the box", async () => {
      const lease = await acquire({}, { ...config, reuseLease: true });
      const box = boxOf(lease);
      box.nextSession = { code: 0, hang: true };
      const first = execute(lease, { timeoutMs: 30_000 });
      await vi.advanceTimersByTimeAsync(10);
      const stopping = hooks.onEnvironmentStopLease!({ ...base, config, providerLeaseId: box.id });
      // Queued behind the stop, which is waiting for the first command.
      const queued = execute(lease, { timeoutMs: 30_000 });
      queued.catch(() => undefined);
      await vi.advanceTimersByTimeAsync(10);
      box.sessions[0]!.finish(0);
      expect(await settle(first)).toMatchObject({ exitCode: 0 });
      expect(await settle(stopping)).toMatchObject({ state: "stopped" });
      await expect(settle(queued)).rejects.toThrow(`Upstash Box ${box.id} was stopped`);
      expect(box.status).toBe("paused");
      expect(box.resume).not.toHaveBeenCalled();
      expect(box.sessions).toHaveLength(1);
    });

    it("refuses file sync, realize, runner ingress, terminals and channels on a stopped lease", async () => {
      const lease = await acquire({}, { ...config, reuseLease: true });
      const box = boxOf(lease);
      await hooks.onEnvironmentReleaseLease!({ ...base, config: { ...config, reuseLease: true }, providerLeaseId: box.id });
      expect(box.status).toBe("paused");
      const stopped = `Upstash Box ${box.id} was stopped`;
      await expect(hooks.onEnvironmentSyncOut!({ ...base, config, lease, operations: [] } as never)).rejects.toThrow(stopped);
      await expect(hooks.onEnvironmentSyncIn!({ ...base, config, lease, operations: [] } as never)).rejects.toThrow(stopped);
      await expect(hooks.onEnvironmentRealizeWorkspace!({ ...base, config, lease, workspace: {} } as never)).rejects.toThrow(stopped);
      await expect(hooks.onEnvironmentRunnerIngressEndpoint!({ ...base, config, lease, port: 43127, path: "/api/runner/v1/connect/x" } as never)).rejects.toThrow(stopped);
      const terminal = { hostRouteId: "route-stopped", driverKey: "upstash-box", companyId: base.companyId, environmentId: base.environmentId, providerLeaseId: box.id };
      await expect(hooks.onLoginPtyOpen!({ ...terminal, loginCommandKey: "claude", sessionHome: "/tmp/paperclip-adapter-login/00000000-0000-4000-8000-000000000000" } as never)).rejects.toThrow(stopped);
      await expect(hooks.onDuplexChannelOpen!({ ...terminal, command: ["node", "-v"] } as never)).rejects.toThrow(stopped);
      expect(box.sessions).toHaveLength(0);
      expect(box.resume).not.toHaveBeenCalled();
      expect(box.status).toBe("paused");
    });

    it("resumes a paused box before running", async () => {
      const lease = await acquire();
      const box = boxOf(lease);
      box.status = "paused";
      await settle(execute(lease));
      expect(box.resume).toHaveBeenCalled();
    });

    it("returns an error result without a lease", async () => {
      const result = await execute({ providerLeaseId: null });
      expect(result).toMatchObject({ exitCode: 1, timedOut: false, stderr: "No provider lease ID available for execution." });
    });
  });

  describe("release, stop, destroy and inspect", () => {
    it("pauses a reused box and returns a receipt only once it is paused", async () => {
      const lease = await acquire({}, { ...config, reuseLease: true });
      const box = boxOf(lease);
      const statuses = ["idle", "idle", "paused"];
      box.getStatus.mockImplementation(async () => ({ status: statuses.shift() ?? "paused" }));
      const receipt = await settle(hooks.onEnvironmentReleaseLease!({ ...base, config: { ...config, reuseLease: true }, providerLeaseId: box.id }));
      expect(receipt).toEqual({ providerLeaseId: box.id, state: "stopped" });
      expect(box.delete).not.toHaveBeenCalled();
    });

    it("deletes a reused box whose pause fails", async () => {
      const lease = await acquire({}, { ...config, reuseLease: true });
      const box = boxOf(lease);
      box.pause.mockRejectedValue(new sdk.BoxError("pause failed", 500));
      const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
      const receipt = await settle(hooks.onEnvironmentReleaseLease!({ ...base, config: { ...config, reuseLease: true }, providerLeaseId: box.id }));
      expect(receipt).toEqual({ providerLeaseId: box.id, state: "destroyed" });
      warn.mockRestore();
    });

    it("throws instead of deleting when stop_and_retain cannot pause", async () => {
      const lease = await acquire();
      const box = boxOf(lease);
      box.pause.mockRejectedValue(new sdk.BoxError("pause failed", 500));
      await expect(settle(hooks.onEnvironmentReleaseLease!({ ...base, config, providerLeaseId: box.id, resourceDisposition: "stop_and_retain" })))
        .rejects.toThrow("pause failed");
      expect(box.delete).not.toHaveBeenCalled();
    });

    it("deletes on release without reuse, and destroy is idempotent", async () => {
      const lease = await acquire();
      const box = boxOf(lease);
      expect(await settle(hooks.onEnvironmentReleaseLease!({ ...base, config, providerLeaseId: box.id }))).toEqual({ providerLeaseId: box.id, state: "destroyed" });
      expect(box.status).toBe("deleted");
      expect(await settle(hooks.onEnvironmentDestroyLease!({ ...base, config, providerLeaseId: box.id }))).toEqual({ providerLeaseId: box.id, state: "destroyed" });
    });

    it("stops by pausing and keeps the box", async () => {
      const lease = await acquire();
      const box = boxOf(lease);
      expect(await settle(hooks.onEnvironmentStopLease!({ ...base, config, providerLeaseId: box.id }))).toEqual({ providerLeaseId: box.id, state: "stopped" });
      expect(box.status).toBe("paused");
    });

    it("maps box status to lease observations and surfaces other errors", async () => {
      const lease = await acquire();
      const box = boxOf(lease);
      const inspect = () => hooks.onEnvironmentInspectLease!({ ...base, config, providerLeaseId: box.id });
      expect((await inspect()).state).toBe("active");
      box.status = "paused";
      expect((await inspect()).state).toBe("stopped");
      box.status = "error";
      expect((await inspect()).state).toBe("unknown");
      box.getStatus.mockRejectedValueOnce(new sdk.BoxError("unauthorized", 401));
      await expect(inspect()).rejects.toThrow("unauthorized");
      box.status = "deleted";
      expect((await inspect()).state).toBe("destroyed");
      expect((await hooks.onEnvironmentInspectLease!({ ...base, config, providerLeaseId: "never-existed" })).state).toBe("destroyed");
    });

    it("falls back to the default workspace when resume gets a blank requested cwd", async () => {
      const lease = await acquire({}, { ...config, reuseLease: true });
      const box = boxOf(lease);
      const { remoteCwd: _cwd, ...withoutCwd } = lease.metadata as Record<string, unknown>;
      const resumed = await hooks.onEnvironmentResumeLease!({ ...base, config, providerLeaseId: box.id, requestedCwd: " ", leaseMetadata: withoutCwd });
      expect(resumed.metadata?.remoteCwd).toBe("/workspace/home/paperclip");
    });

    it("resumes a paused box for the next run and reports a deleted one as expired", async () => {
      const lease = await acquire({}, { ...config, reuseLease: true });
      const box = boxOf(lease);
      box.status = "paused";
      const resumed = await hooks.onEnvironmentResumeLease!({ ...base, config, providerLeaseId: box.id, leaseMetadata: lease.metadata });
      expect(box.resume).toHaveBeenCalled();
      expect(resumed).toMatchObject({ providerLeaseId: box.id, metadata: { resumedLease: true, remoteCwd: "/workspace/home/paperclip" } });
      box.status = "deleted";
      expect(await hooks.onEnvironmentResumeLease!({ ...base, config, providerLeaseId: box.id })).toEqual({ providerLeaseId: null, metadata: { expired: true } });
    });

    it("fails a resume on a box in an error state instead of reporting it expired", async () => {
      // Expired tells Paperclip the box is gone, so it may replace it; an
      // errored box still exists and its files may be recoverable.
      const lease = await acquire({}, { ...config, reuseLease: true });
      const box = boxOf(lease);
      box.status = "error";
      await expect(hooks.onEnvironmentResumeLease!({ ...base, config, providerLeaseId: box.id, leaseMetadata: lease.metadata }))
        .rejects.toThrow(`Upstash Box ${box.id} is in an error state`);
      expect(box.delete).not.toHaveBeenCalled();
      expect(box.status).toBe("error");
    });
  });

  describe("probe", () => {
    it("creates a throwaway box, checks node and deletes it", async () => {
      sdk.Box.create.mockImplementationOnce(async (options: Record<string, unknown>) => {
        const box = sdk.makeBox(undefined, options.labels as string[]);
        box.exec.command.mockResolvedValueOnce({ exitCode: 0, stdout: "v25.9.0\n", stderr: "" });
        return { get id() { return box.id; }, getStatus: box.getStatus, pause: box.pause, resume: box.resume, delete: box.delete, labels: box.labelsApi, exec: box.exec };
      });
      const result = await settle(hooks.onEnvironmentProbe!({ ...base, config }));
      expect(result.ok).toBe(true);
      expect(result.summary).toContain("node v25.9.0");
      expect([...sdk.registry.values()].at(-1)!.status).toBe("deleted");
    });

    it("fails a probe whose box could not be deleted", async () => {
      sdk.Box.create.mockImplementationOnce(async (options: Record<string, unknown>) => {
        const box = sdk.makeBox(undefined, options.labels as string[]);
        box.delete.mockRejectedValue(new sdk.BoxError("upstream unavailable", 503));
        return { get id() { return box.id; }, getStatus: box.getStatus, pause: box.pause, resume: box.resume, delete: box.delete, labels: box.labelsApi, exec: box.exec };
      });
      const result = await settle(hooks.onEnvironmentProbe!({ ...base, config }));
      expect(result.ok).toBe(false);
      expect(result.summary).toContain("could not delete its box");
    });

    it("reports a probe failure without throwing", async () => {
      sdk.Box.create.mockRejectedValueOnce(new sdk.BoxError("invalid api key", 401));
      const result = await hooks.onEnvironmentProbe!({ ...base, config });
      expect(result).toMatchObject({ ok: false, summary: "Upstash Box environment probe failed.", metadata: { error: "invalid api key" } });
    });
  });
});

/** Hold the next call of `fn` until the returned `deliver` is called. */
function hold(fn: ReturnType<typeof vi.fn>) {
  const original = fn.getMockImplementation()! as (...args: unknown[]) => unknown;
  const held: { deliver?: () => void } = {};
  fn.mockImplementationOnce((...args: unknown[]) => new Promise((resolve, reject) => {
    held.deliver = () => Promise.resolve(original(...args)).then(resolve, reject);
  }));
  return held;
}

function pending(promise: Promise<unknown>) {
  const state = { settled: false };
  promise.then(() => { state.settled = true; }, () => { state.settled = true; });
  return state;
}

describe("per-box state after a delete", () => {
  beforeEach(async () => { await hooks.setup!(fakeContext() as never); });

  it("forgets a deleted box's lock and quarantine generation once its work has drained", async () => {
    const lease = await acquire();
    const box = boxOf(lease);
    expect(await execute(lease, { timeoutMs: 30_000 })).toMatchObject({ exitCode: 0 });
    quarantineGenerations.set(box.id, 1);
    expect(locks.has(box.id)).toBe(true);
    await hooks.onEnvironmentDestroyLease!({ ...base, config, providerLeaseId: box.id });
    expect(box.status).toBe("deleted");
    expect(locks.has(box.id)).toBe(false);
    expect(quarantineGenerations.has(box.id)).toBe(false);
  });

  it("still forgets the lock when work queued behind the delete drains after it", async () => {
    const lease = await acquire();
    const box = boxOf(lease);
    const destroying = hooks.onEnvironmentDestroyLease!({ ...base, config, providerLeaseId: box.id });
    const late = execute(lease, { timeoutMs: 30_000 }).catch((error: unknown) => error);
    await destroying;
    await late;
    expect(locks.has(box.id)).toBe(false);
  });
});

describe("work that overlaps a release", () => {
  beforeEach(async () => {
    await hooks.setup!(fakeContext() as never);
    vi.useFakeTimers();
  });
  afterEach(() => vi.useRealTimers());

  const stop = (id: string) => hooks.onEnvironmentStopLease!({ ...base, config, providerLeaseId: id });

  it("waits for an Execute whose control handle is still loading", async () => {
    const lease = await acquire();
    const box = boxOf(lease);
    const lookup = hold(sdk.Box.get as unknown as ReturnType<typeof vi.fn>);
    const running = execute(lease, { commandTimeoutMs: 30_000 });
    await vi.advanceTimersByTimeAsync(10);
    const stopping = stop(box.id);
    const state = pending(stopping);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(state.settled).toBe(false);
    lookup.deliver!();
    expect(await settle(running)).toMatchObject({ exitCode: 0 });
    expect(await settle(stopping)).toMatchObject({ state: "stopped" });
    expect(box.status).toBe("paused");
  });

  it("pauses only after the termination check has sent its last request", async () => {
    const lease = await acquire();
    const box = boxOf(lease);
    box.members = [1, 1, 1, 1, 1, 1, 1, 0]; // survives the grace, so the check sends a kill
    const events: string[] = [];
    const original = box.exec.command.getMockImplementation()! as (command: string) => Promise<unknown>;
    let deliverMembers: (() => void) | undefined;
    box.exec.command.mockImplementation((command: string) => {
      events.push(command.startsWith("pkill") ? "kill" : command.includes("ps -e") ? "list" : "other");
      if (command.includes("ps -e -o sid=") && !deliverMembers) {
        return new Promise((resolve, reject) => { deliverMembers = () => Promise.resolve(original(command)).then(resolve, reject); });
      }
      return original(command);
    });
    box.pause.mockImplementation(async () => { events.push("pause"); box.status = "paused"; });
    box.nextSession = { code: 0, hang: true };
    const running = execute(lease, { commandTimeoutMs: 1_000 });
    await vi.advanceTimersByTimeAsync(1_100);
    const stopping = stop(box.id);
    await vi.advanceTimersByTimeAsync(10);
    deliverMembers!();
    expect(await settle(running)).toMatchObject({ timedOut: true });
    expect(await settle(stopping)).toMatchObject({ state: "stopped" });
    expect(events.at(-1)).toBe("pause");
    expect(events).toContain("kill");
    expect(box.status).toBe("paused");
  });

  it("waits for an Execute's resume before pausing", async () => {
    const lease = await acquire();
    const box = boxOf(lease);
    box.status = "paused";
    const resume = hold(box.resume);
    const running = execute(lease, { commandTimeoutMs: 30_000 });
    await vi.advanceTimersByTimeAsync(10);
    const stopping = stop(box.id);
    const state = pending(stopping);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(state.settled).toBe(false);
    resume.deliver!();
    expect(await settle(running)).toMatchObject({ exitCode: 0 });
    expect(await settle(stopping)).toMatchObject({ state: "stopped" });
    expect(box.status).toBe("paused");
  });

  it("past the drain window, still waits for a held resume, then the command ends itself", async () => {
    const lease = await acquire();
    const box = boxOf(lease);
    box.status = "paused";
    const resume = hold(box.resume);
    const running = execute(lease, { commandTimeoutMs: 30_000 });
    running.catch(() => undefined);
    await vi.advanceTimersByTimeAsync(10);
    const stopping = stop(box.id);
    const state = pending(stopping);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(state.settled).toBe(false);
    resume.deliver!();
    await expect(settle(running)).rejects.toThrow("was released while the command was running");
    expect(await settle(stopping)).toMatchObject({ state: "stopped" });
    expect(box.status).toBe("paused");
  });

  it("repairs a resume that woke the box but whose response was lost", async () => {
    const lease = await acquire();
    const box = boxOf(lease);
    box.status = "paused";
    let deliver!: () => void;
    box.resume.mockImplementationOnce(() => new Promise((_, reject) => {
      deliver = () => { box.status = "idle"; reject(new sdk.BoxError("socket hang up")); };
    }));
    const running = execute(lease, { commandTimeoutMs: 30_000 });
    running.catch(() => undefined);
    await vi.advanceTimersByTimeAsync(10);
    const stopping = stop(box.id);
    await vi.advanceTimersByTimeAsync(10);
    deliver();
    await expect(settle(running)).rejects.toThrow("socket hang up");
    expect(await settle(stopping)).toMatchObject({ state: "stopped" });
    expect(box.status).toBe("paused");
  });

  it.each(["resume", "realize"] as const)("waits for a %s hook's resume before pausing", async (hook) => {
    const lease = await acquire();
    const box = boxOf(lease);
    box.status = "paused";
    const resume = hold(box.resume);
    const setup: Promise<unknown> = hook === "resume"
      ? hooks.onEnvironmentResumeLease!({ ...base, config, providerLeaseId: box.id, leaseMetadata: lease.metadata })
      : hooks.onEnvironmentRealizeWorkspace!({ ...base, config, lease, workspace: {} } as never);
    await vi.advanceTimersByTimeAsync(10);
    const stopping = stop(box.id);
    await vi.advanceTimersByTimeAsync(10);
    resume.deliver!();
    await settle(setup);
    expect(await settle(stopping)).toMatchObject({ state: "stopped" });
    expect(box.status).toBe("paused");
  });

  it.each(["resume", "realize"] as const)("waits for a %s hook's workspace command before pausing", async (hook) => {
    const lease = await acquire();
    const box = boxOf(lease);
    const mkdir = hold(box.exec.command);
    const setup: Promise<unknown> = hook === "resume"
      ? hooks.onEnvironmentResumeLease!({ ...base, config, providerLeaseId: box.id, leaseMetadata: lease.metadata })
      : hooks.onEnvironmentRealizeWorkspace!({ ...base, config, lease, workspace: {} } as never);
    await vi.advanceTimersByTimeAsync(10);
    const stopping = stop(box.id);
    const state = pending(stopping);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(state.settled).toBe(false);
    mkdir.deliver!();
    await settle(setup);
    expect(await settle(stopping)).toMatchObject({ state: "stopped" });
    expect(box.status).toBe("paused");
  });

  it("holds new work until a queued release has finished, then refuses it on the stopped lease", async () => {
    const lease = await acquire();
    const box = boxOf(lease);
    box.nextSession = { code: 0, hang: true };
    const first = execute(lease, { commandTimeoutMs: 30_000 });
    await vi.advanceTimersByTimeAsync(10);
    const stopping = stop(box.id);
    const second = execute(lease, { commandTimeoutMs: 30_000 });
    second.catch(() => undefined);
    await vi.advanceTimersByTimeAsync(10);
    expect(box.sessions).toHaveLength(1);
    box.sessions[0]!.finish(0);
    await settle(first);
    expect(await settle(stopping)).toMatchObject({ state: "stopped" });
    await expect(settle(second)).rejects.toThrow(`Upstash Box ${box.id} was stopped`);
    expect(box.sessions).toHaveLength(1);
    expect(box.resume).not.toHaveBeenCalled();
  });
});

describe("uncertain command endings", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("verifies the process tree when the session connection drops (wait resolves -1)", async () => {
    const lease = await acquire();
    const box = boxOf(lease);
    box.nextSession = { code: -1 };
    box.members = [1, 0]; // still running when checked, gone after the kill
    const result = await settle(execute(lease, { commandTimeoutMs: 30_000 }));
    expect(result.exitCode).toBe(-1);
    expect(box.commands.some((command) => command.includes("ps -e -o sid="))).toBe(true);
    expect(box.commands.some((command) => command.includes("pkill -KILL -s"))).toBe(true);
    expect(result.stderr).toContain("connection");
  });

  it("pauses the box when a dropped session's processes cannot be checked", async () => {
    const lease = await acquire();
    const box = boxOf(lease);
    box.nextSession = { code: -1 };
    box.membersExit = 97;
    await expect(settle(execute(lease, { commandTimeoutMs: 30_000 }))).rejects.toThrow("the box was paused");
    expect(box.status).toBe("paused");
  });

  it("counts time spent checking the running process toward its deadline", async () => {
    const lease = await acquire();
    const box = boxOf(lease);
    box.nextSession = { code: 0, hang: true };
    const leader = hold(box.exec.command);
    const running = execute(lease, { commandTimeoutMs: 1_000 });
    await vi.advanceTimersByTimeAsync(10);
    await vi.advanceTimersByTimeAsync(3_000);
    box.sessions[0]!.finish(0);
    leader.deliver!();
    expect(await settle(running)).toMatchObject({ timedOut: true });
  });
});

describe("fail-closed pause admission", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("blocks workspace export while the timed-out writer still awaits its pause", async () => {
    const lease = await acquire();
    const box = boxOf(lease);
    box.nextSession = { code: 0, hang: true };
    box.terminateNoop = true;
    const pause = hold(box.pause);
    const writer = execute(lease, { commandTimeoutMs: 1_000, timeoutMs: 1_000 });
    writer.catch(() => undefined);
    await vi.advanceTimersByTimeAsync(31_000); // Core's timeoutMs + 30s RPC budget
    expect(box.pause).toHaveBeenCalledOnce();
    expect(box.status).toBe("idle");
    box.nextSession = { code: 0, stdout: "exported while old writer is still running" };
    await expect(settle(execute(lease, { command: "tar", args: ["-c", "."] }))).rejects.toThrow(/unsafe|pause/);
    expect(box.sessions).toHaveLength(1);
    pause.deliver!();
    await expect(settle(writer)).rejects.toThrow("the box was paused");
    // A confirmed pause ended every process: later work may resume the box.
    box.nextSession = { code: 0, stdout: "exported" };
    expect(await settle(execute(lease, { command: "tar", args: ["-c", "."] }))).toMatchObject({ exitCode: 0 });
  });

  it("refuses a command admitted before the pause started once the box is quarantined", async () => {
    const lease = await acquire();
    const box = boxOf(lease);
    box.nextSession = { code: 0, hang: true };
    box.terminateNoop = true;
    const pause = hold(box.pause);
    const writer = execute(lease, { commandTimeoutMs: 1_000, timeoutMs: 1_000 });
    writer.catch(() => undefined);
    await vi.advanceTimersByTimeAsync(10);
    // Admitted while the writer still runs; it waits on its status lookup.
    const lookup = hold(box.getStatus);
    const late = execute(lease, { command: "tar", args: ["-c", "."] });
    late.catch(() => undefined);
    await vi.advanceTimersByTimeAsync(20_000); // writer is now waiting on its pause
    expect(box.pause).toHaveBeenCalledOnce();
    lookup.deliver!();
    await expect(settle(late)).rejects.toThrow(/unsafe|pause/);
    expect(box.sessions).toHaveLength(1);
    pause.deliver!();
    await expect(settle(writer)).rejects.toThrow("the box was paused");
  });
});

describe("launch fence and early exit", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("keeps a successful exit when only the leader check outlasts the deadline", async () => {
    const lease = await acquire();
    const box = boxOf(lease);
    box.nextSession = { code: 0, stdout: "completed immediately" };
    const leader = hold(box.exec.command);
    const running = execute(lease, { commandTimeoutMs: 1_000 });
    await vi.advanceTimersByTimeAsync(3_000);
    leader.deliver!();
    expect(await settle(running)).toMatchObject({ exitCode: 0, timedOut: false, stdout: "completed immediately" });
    expect(box.sessions[0]!.terminate).not.toHaveBeenCalled();
  });

  it("refuses a launch whose session opens while a fail-closed pause is pending", async () => {
    const lease = await acquire();
    const box = boxOf(lease);
    box.nextSession = { code: 0, hang: true };
    box.terminateNoop = true;
    const pause = hold(box.pause);
    const writer = execute(lease, { commandTimeoutMs: 1_000 });
    writer.catch(() => undefined);
    await vi.advanceTimersByTimeAsync(10);
    const handshake = hold(box.exec.session);
    const late = execute(lease, { command: "tar", args: ["-c", "."], commandTimeoutMs: 30_000 });
    late.catch(() => undefined);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(box.pause).toHaveBeenCalledOnce();
    box.nextSession = { code: 0, stdout: "exported while pause was pending" };
    handshake.deliver!();
    await expect(settle(late)).rejects.toThrow(/marked unsafe/);
    expect(box.sessions[1]!.close).toHaveBeenCalled();
    expect(box.sessions[1]!.write).not.toHaveBeenCalled();
    pause.deliver!();
    await expect(settle(writer)).rejects.toThrow("the box was paused");
  });

  it("ends a launch whose session opens after a fail-closed pause was confirmed", async () => {
    const lease = await acquire();
    const box = boxOf(lease);
    box.nextSession = { code: 0, hang: true };
    box.terminateNoop = true;
    const writer = execute(lease, { commandTimeoutMs: 1_000 });
    writer.catch(() => undefined);
    await vi.advanceTimersByTimeAsync(10);
    const handshake = hold(box.exec.session);
    const late = execute(lease, { command: "tar", args: ["-c", "."], commandTimeoutMs: 30_000 });
    late.catch(() => undefined);
    await expect(settle(writer)).rejects.toThrow("the box was paused");
    box.terminateNoop = false;
    box.members = [1, 0];
    box.nextSession = { code: 0, hang: true };
    handshake.deliver!();
    await expect(settle(late)).rejects.toThrow(/so it was ended/);
    expect(box.sessions[1]!.terminate).toHaveBeenCalled();
    expect(box.sessions[1]!.write).not.toHaveBeenCalled();
    expect(box.pause).toHaveBeenCalledOnce();
  });
});

describe("incremental output", () => {
  beforeEach(async () => {
    executionLog.mockReset();
    await hooks.setup!(fakeContext() as never);
  });

  it("streams each chunk as it arrives and keeps the full output in the result", async () => {
    const lease = await acquire();
    const box = boxOf(lease);
    box.nextSession = { code: 0, hang: true };
    const running = execute(lease);
    await vi.waitFor(() => expect(box.sessions).toHaveLength(1));
    const session = box.sessions[0]!;
    session.onStdout!(new TextEncoder().encode("first "));
    session.onStderr!(new TextEncoder().encode("warn"));
    // A multibyte character split across chunks is held until it completes.
    const euro = new TextEncoder().encode("€");
    session.onStdout!(euro.slice(0, 1));
    session.onStdout!(euro.slice(1));
    expect(executionLog.mock.calls).toEqual([["stdout", "first "], ["stderr", "warn"], ["stdout", "€"]]);
    session.finish(0);
    expect(await running).toMatchObject({ exitCode: 0, stdout: "first €", stderr: "warn" });
  });

  it("splits a chunk the host would drop for its size", async () => {
    const lease = await acquire();
    const box = boxOf(lease);
    const big = "x".repeat(2_000_000);
    box.nextSession = { code: 0, stdout: big };
    const result = await execute(lease);
    expect(result.stdout).toBe(big);
    const sizes = executionLog.mock.calls.map(([, text]) => (text as string).length);
    expect(Math.max(...sizes)).toBeLessThanOrEqual(1_000_000);
    expect(sizes.reduce((a, b) => a + b, 0)).toBe(2_000_000);
  });
});

describe("deadline-bound leases (login sessions)", () => {
  beforeEach(async () => {
    sdk.ephemeral.overshootS = 0;
    sdk.ephemeralCalls.length = 0;
    await hooks.setup!(fakeContext() as never);
  });
  const deadline = (ms: number) => new Date(Date.now() + ms).toISOString();

  it("creates an ephemeral box that expires before the deadline and reports its real expiry", async () => {
    const requested = deadline(15 * 60_000);
    const regularCreates = sdk.createCalls.length;
    const lease = await acquire({ requestedExpiresAt: requested });
    expect(sdk.ephemeralCalls).toHaveLength(1);
    const ttl = sdk.ephemeralCalls[0]!.ttl as number;
    expect(ttl).toBeGreaterThan(15 * 60 - 10);
    expect(ttl).toBeLessThanOrEqual(15 * 60 - 5);
    expect(sdk.ephemeralCalls[0]).toMatchObject({ runtime: "node", size: "small" });
    expect((sdk.ephemeralCalls[0]!.labels as string[])[1]).toMatch(OWNER_LABEL);
    expect(Date.parse(lease.expiresAt!)).toBeLessThanOrEqual(Date.parse(requested));
    expect(lease.metadata).toMatchObject({ ephemeral: true, expiresAt: lease.expiresAt });
    expect(sdk.createCalls).toHaveLength(regularCreates);
  });

  it("starts a login box from the configured snapshot", async () => {
    await acquire({ requestedExpiresAt: deadline(600_000) }, { ...config, snapshot: "snap-1" });
    expect(sdk.ephemeralCalls[0]).toMatchObject({ snapshot: "snap-1" });
  });

  it("refuses a deadline too close to create a box before it, without creating one", async () => {
    await expect(acquire({ requestedExpiresAt: deadline(4_000) })).rejects.toThrow(/too soon/);
    await expect(acquire({ requestedExpiresAt: "not a date" })).rejects.toThrow(/not a valid timestamp/);
    expect(sdk.ephemeralCalls).toHaveLength(0);
  });

  it("deletes the box and fails when Upstash Box would keep it past the deadline", async () => {
    sdk.ephemeral.overshootS = 60;
    await expect(acquire({ requestedExpiresAt: deadline(600_000) })).rejects.toThrow(/after the requested/);
    const created = [...sdk.registry.values()].at(-1)!;
    expect(created.delete).toHaveBeenCalled();
  });

  it("deletes a login box on release, even with reuse on, and never pauses it", async () => {
    const reuse = { ...config, reuseLease: true };
    const lease = await acquire({ requestedExpiresAt: deadline(600_000) }, reuse);
    const box = boxOf(lease);
    const receipt = await hooks.onEnvironmentReleaseLease!({ ...base, config: reuse, providerLeaseId: lease.providerLeaseId, leaseMetadata: lease.metadata });
    expect(receipt).toMatchObject({ state: "destroyed" });
    expect(box.pause).not.toHaveBeenCalled();
    expect(box.delete).toHaveBeenCalled();
  });

  it("refuses to stop and retain a login box rather than delete it", async () => {
    const lease = await acquire({ requestedExpiresAt: deadline(600_000) });
    const box = boxOf(lease);
    await expect(hooks.onEnvironmentStopLease!({ ...base, config, providerLeaseId: lease.providerLeaseId, leaseMetadata: lease.metadata })).rejects.toThrow(/cannot be stopped and retained/);
    await expect(hooks.onEnvironmentReleaseLease!({ ...base, config, providerLeaseId: lease.providerLeaseId, leaseMetadata: lease.metadata, resourceDisposition: "stop_and_retain" })).rejects.toThrow(/cannot be stopped and retained/);
    expect(box.delete).not.toHaveBeenCalled();
  });

  it("treats an expired box (410) as gone", async () => {
    const lease = await acquire({ requestedExpiresAt: deadline(600_000) });
    const box = boxOf(lease);
    box.getStatus.mockRejectedValue(new sdk.BoxError("Box has expired", 410));
    box.delete.mockRejectedValue(new sdk.BoxError("Box has expired", 410));
    expect(await hooks.onEnvironmentInspectLease!({ ...base, config, providerLeaseId: lease.providerLeaseId! } as never)).toMatchObject({ state: "destroyed" });
    expect(await hooks.onEnvironmentReleaseLease!({ ...base, config, providerLeaseId: lease.providerLeaseId, leaseMetadata: lease.metadata })).toMatchObject({ state: "destroyed" });
  });

  it("deletes a login box whose command could not be confirmed ended, since it cannot pause", async () => {
    vi.useFakeTimers();
    try {
      const lease = await acquire({ requestedExpiresAt: deadline(600_000) });
      const box = boxOf(lease);
      box.nextSession = { code: 0, hang: true };
      box.terminateNoop = true;
      box.members = [1];
      const running = execute(lease, { commandTimeoutMs: 1_000 });
      await expect(settle(running)).rejects.toThrow(/ephemeral box was deleted/);
      expect(box.pause).not.toHaveBeenCalled();
      expect(box.delete).toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("login terminal", () => {
  const loginPty = { output: vi.fn(), exit: vi.fn() };
  const HOME = "/tmp/paperclip-adapter-login/0b6f2a3e-4c1d-4b8e-9f00-123456789abc";
  beforeEach(async () => {
    loginPty.output.mockReset();
    loginPty.exit.mockReset();
    await hooks.setup!({ ...fakeContext(), loginPty } as never);
  });
  afterEach(async () => {
    await hooks.onLoginPtyClose!({ hostRouteId: "route-1" });
  });
  async function loginLease() {
    return await acquire({ requestedExpiresAt: new Date(Date.now() + 600_000).toISOString() });
  }
  const open = (lease: { providerLeaseId: string | null }, extra: Record<string, unknown> = {}) => hooks.onLoginPtyOpen!({
    hostRouteId: "route-1", driverKey: "upstash-box", companyId: base.companyId, environmentId: base.environmentId,
    providerLeaseId: lease.providerLeaseId!, loginCommandKey: "claude", sessionHome: HOME, ...extra,
  } as never);

  it("declares the login terminal in the manifest", async () => {
    const { default: manifest } = await import("./manifest.js");
    expect(manifest.environmentDrivers![0]).toMatchObject({ supportsLoginPty: true });
  });

  it("runs only the fixed claude command on a TTY in the session home's box and streams its output", async () => {
    const lease = await loginLease();
    const box = boxOf(lease);
    box.nextSession = { code: 0, hang: true };
    const { workerSessionId } = await open(lease);
    expect(box.commands).toContain(`mkdir -p '${HOME}'`);
    const session = box.sessions.at(-1)!;
    expect(session.cmd).toBe("exec claude setup-token");
    expect(session.tty).toBe(true);
    const euro = new TextEncoder().encode("Paste code: €");
    session.onStdout!(euro.slice(0, euro.length - 1));
    session.onStdout!(euro.slice(euro.length - 1));
    expect(loginPty.output.mock.calls.map((call) => call[2]).join("")).toBe("Paste code: €");
    expect(loginPty.output.mock.calls[0]!.slice(0, 2)).toEqual(["route-1", workerSessionId]);

    await hooks.onLoginPtyInput!({ workerSessionId, inputId: "in-1", data: "code\r" });
    await hooks.onLoginPtyInput!({ workerSessionId, inputId: "in-1", data: "code\r" }); // a retry
    expect(session.written).toEqual(["code\r"]);

    session.finish(0);
    await vi.waitFor(() => expect(loginPty.exit).toHaveBeenCalledWith("route-1", workerSessionId, 0));
    expect(loginPty.exit).toHaveBeenCalledOnce();
  });

  it("rejects an unknown command key, a bad session home, a duplicate route and a lease of another environment", async () => {
    const lease = await loginLease();
    const box = boxOf(lease);
    box.nextSession = { code: 0, hang: true };
    await expect(open(lease, { loginCommandKey: "bash" })).rejects.toThrow(/not supported/);
    await expect(open(lease, { sessionHome: "/tmp/paperclip-adapter-login/../../etc" })).rejects.toThrow(/session home/);
    await expect(open(lease, { environmentId: "env-other" })).rejects.toThrow(/does not match/);
    await expect(open({ providerLeaseId: "box-unknown" })).rejects.toThrow(/does not match/);
    expect(box.sessions).toHaveLength(0);
    await open(lease);
    await expect(open(lease)).rejects.toThrow(/already open/);
    expect(box.sessions).toHaveLength(1);
  });

  it("opens no terminal when the session home cannot be created", async () => {
    const lease = await loginLease();
    const box = boxOf(lease);
    box.exec.command.mockResolvedValueOnce({ exitCode: 1, stdout: "", stderr: "denied" });
    await expect(open(lease)).rejects.toThrow(/could not be created/);
    expect(box.sessions).toHaveLength(0);
  });

  it("maps a lost connection to a null exit, keeps the entry after stop, and closes idempotently", async () => {
    const lease = await loginLease();
    const box = boxOf(lease);
    box.nextSession = { code: 0, hang: true };
    const { workerSessionId } = await open(lease);
    const session = box.sessions.at(-1)!;
    await hooks.onLoginPtyStop!({ workerSessionId });
    expect(session.kill).toHaveBeenCalledWith("TERM");
    session.finish(-1);
    await vi.waitFor(() => expect(loginPty.exit).toHaveBeenCalledWith("route-1", workerSessionId, null));
    expect(await hooks.onLoginPtyClose!({ hostRouteId: "route-1" })).toEqual({ hostRouteId: "route-1" });
    expect(session.close).toHaveBeenCalled();
    expect(await hooks.onLoginPtyClose!({ hostRouteId: "route-1" })).toEqual({ hostRouteId: "route-1" });
  });

  it("ends a terminal whose route was closed while it was opening", async () => {
    const lease = await loginLease();
    const box = boxOf(lease);
    box.nextSession = { code: 0, hang: true };
    const handshake = hold(box.exec.session);
    const opening = open(lease);
    opening.catch(() => undefined);
    await vi.waitFor(() => expect(handshake.deliver).toBeDefined());
    expect(await hooks.onLoginPtyClose!({ hostRouteId: "route-1" })).toEqual({ hostRouteId: "route-1" });
    handshake.deliver!();
    await expect(opening).rejects.toThrow(/closed while it was opening/);
    expect(box.sessions.at(-1)!.close).toHaveBeenCalled();
    // The route is free again, and a fresh open works.
    box.nextSession = { code: 0, hang: true };
    await open(lease);
  });

  it("closes a box's terminals when the box is released", async () => {
    const lease = await loginLease();
    const box = boxOf(lease);
    box.nextSession = { code: 0, hang: true };
    await open(lease);
    const session = box.sessions.at(-1)!;
    await hooks.onEnvironmentReleaseLease!({ ...base, config, providerLeaseId: lease.providerLeaseId, leaseMetadata: lease.metadata });
    expect(session.close).toHaveBeenCalled();
  });
});

describe("interactive setup and templates", () => {
  beforeEach(async () => {
    sdk.snapshotStatus.value = "ready";
    await hooks.setup!(fakeContext() as never);
  });
  const start = (extra: Record<string, unknown> = {}, cfg: Record<string, unknown> = config) => hooks.onEnvironmentStartInteractiveSetup!({
    ...base, config: cfg, sessionId: "setup-1", expiresAt: "2030-01-01T00:00:00.000Z", connectionExpiresInMinutes: 15, ...extra,
  } as never);

  it("declares setup over SSH and snapshot templates in the manifest", async () => {
    const { default: manifest } = await import("./manifest.js");
    expect(manifest.environmentDrivers![0]).toMatchObject({
      supportsInteractiveSetup: true,
      interactiveSetupConnectionTypes: ["ssh"],
      supportsTemplateCapture: true,
      supportsTemplateDelete: true,
      templateRefKind: "snapshot",
      templateConfigBinding: { field: "snapshot", unsetFields: [] },
    });
  });

  it("starts a labelled setup box and returns an SSH command that carries no credential", async () => {
    const session = await start();
    const box = sdk.registry.get(session.providerLeaseId!)!;
    expect(box.labels[0]).toBe("paperclip");
    expect(session).toMatchObject({
      status: "waiting_for_user",
      connectionSummary: { type: "ssh", hostRedacted: true, portRedacted: true },
      connectionPayload: { type: "ssh", command: `ssh ${box.id}@us-east-1.box.upstash.com`, token: null },
      expiresAt: "2030-01-01T00:00:00.000Z",
    });
    expect(JSON.stringify(session)).not.toContain("box_test_key");
  });

  it("starts from the template being refined, else from the configured snapshot", async () => {
    const before = sdk.snapshotCalls.length;
    await start({ sourceTemplateRef: "snap-base", sourceTemplateKind: "snapshot" });
    await start({}, { ...config, snapshot: "snap-config" });
    expect(sdk.snapshotCalls.slice(before).map((call) => call.snapshot)).toEqual(["snap-base", "snap-config"]);
  });

  it("reports the setup status and mints the payload only when asked", async () => {
    const session = await start();
    const get = (include: boolean) => hooks.onEnvironmentGetInteractiveSetup!({
      ...base, config, providerLeaseId: session.providerLeaseId, setupMetadata: session.metadata, includeConnectionPayload: include,
    } as never);
    expect(await get(false)).toMatchObject({ status: "waiting_for_user", expiresAt: "2030-01-01T00:00:00.000Z" });
    expect((await get(false)).connectionPayload).toBeUndefined();
    expect((await get(true)).connectionPayload).toMatchObject({ type: "ssh", token: null });
    sdk.registry.get(session.providerLeaseId!)!.status = "deleted";
    expect(await get(true)).toMatchObject({ status: "missing", connectionSummary: null });
  });

  it("captures the setup box as a snapshot and returns its ID as the template", async () => {
    const session = await start();
    const result = await hooks.onEnvironmentCaptureTemplate!({
      ...base, config, providerLeaseId: session.providerLeaseId, setupMetadata: session.metadata, templateLabel: "Node + Repo!",
    } as never);
    const taken = sdk.snapshotTaken.at(-1)!;
    expect(result).toMatchObject({ templateRef: taken.id, templateKind: "snapshot" });
    expect(taken.name).toMatch(/^paperclip-node-repo-[0-9a-f]{8}$/);
    expect(taken.box_id).toBe(session.providerLeaseId);
  });

  it("fails a capture whose snapshot did not become ready", async () => {
    const session = await start();
    sdk.snapshotStatus.value = "error";
    await expect(hooks.onEnvironmentCaptureTemplate!({ ...base, config, providerLeaseId: session.providerLeaseId } as never)).rejects.toThrow(/status error/);
  });

  it("deletes the setup box on cancel and reports why", async () => {
    const session = await start();
    const box = sdk.registry.get(session.providerLeaseId!)!;
    const cancel = (reason?: string) => hooks.onEnvironmentCancelInteractiveSetup!({ ...base, config, providerLeaseId: session.providerLeaseId, reason } as never);
    expect(await cancel("timed_out")).toEqual({ status: "timed_out" });
    expect(box.delete).toHaveBeenCalled();
    expect(await cancel()).toEqual({ status: "missing" });
    expect(await hooks.onEnvironmentCancelInteractiveSetup!({ ...base, config, providerLeaseId: null } as never)).toEqual({ status: "missing" });
  });

  it("deletes exactly one snapshot, and never calls the API without an ID", async () => {
    sdk.snapshots.set("snap-keep", { id: "snap-keep", name: "keep", box_id: "b" });
    sdk.snapshots.set("snap-drop", { id: "snap-drop", name: "drop", box_id: "b" });
    const remove = (templateRef: string, templateKind = "snapshot") => hooks.onEnvironmentDeleteTemplate!({ ...base, config, templateRef, templateKind } as never);
    const calls = sdk.Box.deleteSnapshots.mock.calls.length;
    expect(await remove("  ")).toEqual({ deleted: false });
    expect(await remove("snap-drop", "image")).toEqual({ deleted: false });
    expect(sdk.Box.deleteSnapshots.mock.calls.length).toBe(calls);
    expect(await remove("snap-drop")).toEqual({ deleted: true });
    expect(sdk.snapshots.has("snap-keep")).toBe(true);
    expect(await remove("snap-drop")).toEqual({ deleted: false });
  });
});

describe("duplex channel", () => {
  const duplexChannel = { data: vi.fn(), exit: vi.fn() };
  beforeEach(async () => {
    duplexChannel.data.mockReset();
    duplexChannel.exit.mockReset();
    await hooks.setup!({ ...fakeContext(), duplexChannel } as never);
  });
  afterEach(async () => {
    await hooks.onDuplexChannelClose!({ hostRouteId: "duplex-1" });
  });
  const open = (lease: { providerLeaseId: string | null }, extra: Record<string, unknown> = {}) => hooks.onDuplexChannelOpen!({
    hostRouteId: "duplex-1", driverKey: "upstash-box", companyId: base.companyId, environmentId: base.environmentId,
    providerLeaseId: lease.providerLeaseId!, command: ["node", "/tmp/gateway.js", "--port; rm -rf /"], ...extra,
  } as never);
  const b64 = (text: string) => Buffer.from(text).toString("base64");

  it("declares the duplex command stream", async () => {
    const { default: manifest } = await import("./manifest.js");
    expect(manifest.environmentDrivers![0]!.sandboxCapabilities).toMatchObject({ duplexCommandStream: true });
  });

  it("runs the argv without a shell or TTY and passes bytes both ways", async () => {
    const lease = await acquire();
    const box = boxOf(lease);
    box.nextSession = { code: 0, hang: true };
    const { hostRouteId, workerSessionId } = await open(lease);
    expect(hostRouteId).toBe("duplex-1");
    const options = box.exec.session.mock.calls.at(-1)![0] as { argv?: string[]; cmd?: string; tty?: boolean; onStderr?: unknown };
    expect(options).toMatchObject({ argv: ["node", "/tmp/gateway.js", "--port; rm -rf /"], tty: false });
    expect(options.cmd).toBeUndefined();
    expect(options.onStderr).toBeUndefined(); // stderr never enters the channel

    const session = box.sessions.at(-1)!;
    const frame = new Uint8Array([0, 0, 4, 1, 255, 0x80]);
    session.onStdout!(frame);
    expect(duplexChannel.data).toHaveBeenCalledWith("duplex-1", workerSessionId, frame);

    await hooks.onDuplexChannelWrite!({ hostRouteId, workerSessionId, data: b64("ping") });
    expect(Buffer.from(session.write.mock.calls[0]![0] as Uint8Array).toString()).toBe("ping");
    await expect(hooks.onDuplexChannelWrite!({ hostRouteId, workerSessionId: "other", data: b64("x") })).rejects.toThrow(/No open duplex channel/);

    session.finish(3);
    await vi.waitFor(() => expect(duplexChannel.exit).toHaveBeenCalledWith("duplex-1", workerSessionId, 3));
  });

  it("reports a dropped connection as a transport close", async () => {
    const lease = await acquire();
    const box = boxOf(lease);
    box.nextSession = { code: 0, hang: true };
    const { workerSessionId } = await open(lease);
    box.sessions.at(-1)!.finish(-1);
    await vi.waitFor(() => expect(duplexChannel.exit).toHaveBeenCalledWith("duplex-1", workerSessionId, null, true));
  });

  it("stops only the exact pair, closes by route idempotently, and rejects a reused route", async () => {
    const lease = await acquire();
    const box = boxOf(lease);
    box.nextSession = { code: 0, hang: true };
    const { workerSessionId } = await open(lease);
    await expect(open(lease)).rejects.toThrow(/already open/);
    const session = box.sessions.at(-1)!;
    await hooks.onDuplexChannelStop!({ hostRouteId: "duplex-1", workerSessionId: "other" });
    expect(session.kill).not.toHaveBeenCalled();
    await hooks.onDuplexChannelStop!({ hostRouteId: "duplex-1", workerSessionId });
    expect(session.kill).toHaveBeenCalledWith("TERM");
    expect(await hooks.onDuplexChannelClose!({ hostRouteId: "duplex-1" })).toEqual({ hostRouteId: "duplex-1", workerSessionId });
    expect(session.close).toHaveBeenCalled();
    expect(await hooks.onDuplexChannelClose!({ hostRouteId: "duplex-1" })).toEqual({ hostRouteId: "duplex-1" });
  });

  it("ends a channel whose route was closed while it was opening", async () => {
    const lease = await acquire();
    const box = boxOf(lease);
    box.nextSession = { code: 0, hang: true };
    const handshake = hold(box.exec.session);
    const opening = open(lease);
    opening.catch(() => undefined);
    await vi.waitFor(() => expect(handshake.deliver).toBeDefined());
    expect(await hooks.onDuplexChannelClose!({ hostRouteId: "duplex-1" })).toEqual({ hostRouteId: "duplex-1" });
    handshake.deliver!();
    await expect(opening).rejects.toThrow(/closed while it was opening/);
    expect(box.sessions.at(-1)!.close).toHaveBeenCalled();
  });

  it("refuses a lease of another environment and closes channels when the box is released", async () => {
    const lease = await acquire();
    const box = boxOf(lease);
    box.nextSession = { code: 0, hang: true };
    await expect(open(lease, { companyId: "company-other" })).rejects.toThrow(/does not match/);
    await open(lease);
    const session = box.sessions.at(-1)!;
    await hooks.onEnvironmentReleaseLease!({ ...base, config, providerLeaseId: lease.providerLeaseId });
    expect(session.close).toHaveBeenCalled();
  });
});

describe("runner ingress", () => {
  const updatedAt = new Map<string, number>();
  beforeEach(async () => {
    await hooks.setup!(fakeContext() as never);
    vi.stubGlobal("fetch", vi.fn(async (url: string, init: { headers: Record<string, string> }) => {
      const id = decodeURIComponent(String(url).split("/v2/box/")[1]!);
      expect(init.headers.Authorization).toMatch(/^Bearer box_(test|rotated)_key$/);
      if (!sdk.registry.has(id)) return new Response("{}", { status: 404 });
      return new Response(JSON.stringify({ id, updated_at: updatedAt.get(id) ?? 100 }), { status: 200 });
    }));
  });
  afterEach(() => vi.unstubAllGlobals());
  const PATH = "/api/runner/v1/connect/run-abc";
  const ingress = (lease: { providerLeaseId: string | null }, extra: Record<string, unknown> = {}) => hooks.onEnvironmentRunnerIngressEndpoint!({
    ...base, config, lease, port: 43127, path: PATH, ...extra,
  } as never);

  it("declares runner ingress", async () => {
    const { default: manifest } = await import("./manifest.js");
    expect(manifest.environmentDrivers![0]!.sandboxCapabilities).toMatchObject({ runnerWebSocketIngress: true });
  });

  it("returns a bearer-token wss URL with the exact path, and reuses its token", async () => {
    const lease = await acquire();
    const box = boxOf(lease);
    const first = await ingress(lease);
    expect(first).toMatchObject({
      kind: "authenticated_websocket",
      websocketUrl: `wss://${box.id}-43127.preview.box.upstash.com${PATH}`,
      secretHeaders: [{ name: "Authorization", value: "Bearer tok-" + first.secretHeaders[0]!.value.split("tok-")[1] }],
    });
    const url = new URL(first.websocketUrl);
    expect(url.pathname).toBe(PATH);
    expect(url.search + url.hash + url.username).toBe("");
    const second = await ingress(lease);
    // Minting again would void the first token.
    expect(box.getPublicURL).toHaveBeenCalledOnce();
    expect(second.secretHeaders).toEqual(first.secretHeaders);
    expect(second.generation).toBe(first.generation);
  });

  it("mints one token for concurrent requests, and retries after a failed mint", async () => {
    const lease = await acquire();
    const box = boxOf(lease);
    let deliver!: () => void;
    const mint = box.getPublicURL.getMockImplementation()! as (port: number) => Promise<unknown>;
    box.getPublicURL.mockImplementationOnce((port: number) => new Promise((resolve) => { deliver = () => resolve(mint(port)); }));
    const a = ingress(lease);
    const b = ingress(lease);
    for (let i = 0; i < 50 && !deliver; i++) await new Promise((resolve) => setImmediate(resolve));
    await new Promise((resolve) => setTimeout(resolve, 20));
    deliver();
    const [first, second] = await Promise.all([a, b]);
    expect(box.getPublicURL).toHaveBeenCalledOnce();
    expect(second.secretHeaders).toEqual(first.secretHeaders);

    const other = boxOf(await acquire());
    other.getPublicURL.mockRejectedValueOnce(new sdk.BoxError("preview failed", 500));
    const otherLease = { providerLeaseId: other.id, metadata: { remoteCwd: "/workspace/home/paperclip" } };
    await expect(ingress(otherLease)).rejects.toThrow();
    expect((await ingress(otherLease)).kind).toBe("authenticated_websocket");
    expect(other.getPublicURL).toHaveBeenCalledTimes(2);
  });

  it("revokes the runner URL before a stop pauses the box, and mints a fresh one after resume", async () => {
    // A request to a public URL wakes a paused box, so an endpoint issued
    // before the stop must not outlive it.
    const lease = await acquire({}, { ...config, reuseLease: true });
    const box = boxOf(lease);
    const before = await ingress(lease);
    const order: string[] = [];
    box.deletePublicURL.mockImplementation(async (port: number) => { order.push(`revoke ${port}`); });
    const pause = box.pause.getMockImplementation()! as () => Promise<void>;
    box.pause.mockImplementation(async () => { order.push("pause"); await pause(); });
    expect(await hooks.onEnvironmentStopLease!({ ...base, config, providerLeaseId: box.id })).toMatchObject({ state: "stopped" });
    expect(order).toEqual(["revoke 43127", "pause"]);
    await hooks.onEnvironmentResumeLease!({ ...base, config, providerLeaseId: box.id, leaseMetadata: lease.metadata });
    const after = await ingress(lease);
    expect(box.getPublicURL).toHaveBeenCalledTimes(2);
    expect(after.secretHeaders).not.toEqual(before.secretHeaders);
  });

  it("retries a runner URL revoke that failed once", async () => {
    const lease = await acquire({}, { ...config, reuseLease: true });
    const box = boxOf(lease);
    await ingress(lease);
    box.deletePublicURL.mockRejectedValueOnce(new sdk.BoxError("revoke failed", 500));
    expect(await hooks.onEnvironmentStopLease!({ ...base, config, providerLeaseId: box.id })).toMatchObject({ state: "stopped" });
    expect(box.deletePublicURL).toHaveBeenCalledTimes(2);
  });

  it("keeps the box when the runner URL cannot be revoked: a stop still pauses it", async () => {
    const lease = await acquire({}, { ...config, reuseLease: true });
    const box = boxOf(lease);
    await ingress(lease);
    box.deletePublicURL.mockRejectedValue(new sdk.BoxError("revoke failed", 500));
    expect(await hooks.onEnvironmentStopLease!({ ...base, config, providerLeaseId: box.id })).toMatchObject({ state: "stopped" });
    expect(box.deletePublicURL).toHaveBeenCalledTimes(3);
    expect(box.pause).toHaveBeenCalledOnce();
    expect(box.status).toBe("paused");
  });

  it("never lets a failed revoke cost a reusable box its files on an ordinary release", async () => {
    // Paperclip turns any failed release into pending cleanup, and its cleanup
    // worker destroys the box. So a revoke that keeps failing must not fail the
    // release: the box is paused and kept, and the next resume mints a new
    // token, which voids the old one.
    const lease = await acquire({}, { ...config, reuseLease: true });
    const box = boxOf(lease);
    await ingress(lease);
    box.deletePublicURL.mockRejectedValue(new sdk.BoxError("revoke failed", 500));
    expect(await hooks.onEnvironmentReleaseLease!({ ...base, config: { ...config, reuseLease: true }, providerLeaseId: box.id })).toEqual({ providerLeaseId: box.id, state: "stopped" });
    expect(box.delete).not.toHaveBeenCalled();
    expect(box.status).toBe("paused");
  });

  it("spends at most the revoke budget before pausing, with one request in flight", async () => {
    vi.useFakeTimers();
    try {
      const lease = await acquire({}, { ...config, reuseLease: true });
      const box = boxOf(lease);
      box.deletePublicURL.mockImplementation(() => new Promise(() => undefined)); // never answers
      let pausedAt = -1;
      const started = Date.now();
      const pause = box.pause.getMockImplementation()! as () => Promise<void>;
      box.pause.mockImplementation(async () => { pausedAt = Date.now() - started; await pause(); });
      const stopping = hooks.onEnvironmentStopLease!({ ...base, config, providerLeaseId: box.id });
      await vi.advanceTimersByTimeAsync(REVOKE_BUDGET_MS + 1_000);
      expect(await settle(stopping)).toMatchObject({ state: "stopped" });
      expect(pausedAt).toBeGreaterThanOrEqual(0);
      expect(pausedAt).toBeLessThanOrEqual(REVOKE_BUDGET_MS + 100);
      expect(box.deletePublicURL).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not publish an endpoint while an earlier stop's revoke is still unanswered", async () => {
    // Paperclip's runner refreshes an endpoint only on 401/403, so a URL that a
    // late delete removes (404) would never be replaced: publish only after it.
    vi.useFakeTimers();
    try {
      const lease = await acquire({}, { ...config, reuseLease: true });
      const box = boxOf(lease);
      await settle(ingress(lease));
      let deliverLateDelete!: () => void;
      box.deletePublicURL.mockImplementationOnce(() => new Promise<void>((resolve) => { deliverLateDelete = resolve; }));
      const stopping = hooks.onEnvironmentStopLease!({ ...base, config, providerLeaseId: box.id });
      await vi.advanceTimersByTimeAsync(REVOKE_BUDGET_MS + 1_000);
      expect(await settle(stopping)).toMatchObject({ state: "stopped" });
      await settle(hooks.onEnvironmentResumeLease!({ ...base, config, providerLeaseId: box.id, leaseMetadata: lease.metadata }));
      const refused = ingress(lease);
      refused.catch(() => undefined);
      await vi.advanceTimersByTimeAsync(REVOKE_SETTLE_WAIT_MS + 1_000);
      const error = await refused.then(() => null, (e: unknown) => e);
      expect(error).toBeInstanceOf(PluginEnvironmentRunnerIngressError);
      expect(error).toMatchObject({ failure: { phase: "private_preview", httpStatus: 503 } });
      expect(box.getPublicURL).toHaveBeenCalledOnce();
      // Once the delete has landed, the endpoint is published.
      deliverLateDelete();
      await vi.advanceTimersByTimeAsync(10);
      expect((await settle(ingress(lease))).kind).toBe("authenticated_websocket");
      expect(box.getPublicURL).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("forgets the endpoint cached under every API key when the box's URL is revoked", async () => {
    vi.useFakeTimers();
    try {
      const lease = await acquire({}, { ...config, reuseLease: true });
      const box = boxOf(lease);
      const rotated = { ...config, apiKey: "box_rotated_key" };
      await settle(ingress(lease));
      await settle(hooks.onEnvironmentRunnerIngressEndpoint!({ ...base, config: rotated, lease, port: 43127, path: PATH } as never));
      const minted = box.getPublicURL.mock.calls.length;
      let deliverLateDelete!: () => void;
      box.deletePublicURL.mockImplementationOnce(() => new Promise<void>((resolve) => { deliverLateDelete = resolve; }));
      const stopping = hooks.onEnvironmentStopLease!({ ...base, config, providerLeaseId: box.id });
      await vi.advanceTimersByTimeAsync(REVOKE_BUDGET_MS + 1_000);
      await settle(stopping);
      deliverLateDelete();
      await vi.advanceTimersByTimeAsync(10);
      await settle(hooks.onEnvironmentResumeLease!({ ...base, config: rotated, providerLeaseId: box.id, leaseMetadata: lease.metadata }));
      await settle(hooks.onEnvironmentRunnerIngressEndpoint!({ ...base, config: rotated, lease, port: 43127, path: PATH } as never));
      expect(box.getPublicURL.mock.calls.length).toBe(minted + 1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("treats a runner URL that is already gone as revoked", async () => {
    const lease = await acquire({}, { ...config, reuseLease: true });
    const box = boxOf(lease);
    box.deletePublicURL.mockRejectedValueOnce(new sdk.BoxError("public URL not found", 404));
    expect(await hooks.onEnvironmentStopLease!({ ...base, config, providerLeaseId: box.id })).toMatchObject({ state: "stopped" });
  });

  it("changes the generation when the box was paused and resumed, not otherwise", async () => {
    const lease = await acquire();
    const before = await ingress(lease);
    updatedAt.set(lease.providerLeaseId!, 200);
    const after = await ingress(lease);
    expect(after.generation).not.toBe(before.generation);
    expect(after.generation).toMatch(/^[0-9a-f]{32}$/);
  });

  it("resumes a paused box before handing out its endpoint", async () => {
    const lease = await acquire();
    const box = boxOf(lease);
    box.status = "paused";
    await ingress(lease);
    expect(box.resume).toHaveBeenCalled();
  });

  it("rejects another port or path shape", async () => {
    const lease = await acquire();
    await expect(ingress(lease, { port: 8080 })).rejects.toThrow(/port 43127/);
    await expect(ingress(lease, { path: "/api/runner/v1/connect/a/b" })).rejects.toThrow(/path is invalid/);
    await expect(ingress(lease, { path: "/other" })).rejects.toThrow(/path is invalid/);
    expect(boxOf(lease).getPublicURL).not.toHaveBeenCalled();
  });

  it("reports a refused public URL as a typed ingress failure", async () => {
    const lease = await acquire();
    boxOf(lease).getPublicURL.mockRejectedValueOnce(new sdk.BoxError("forbidden", 403));
    const error = await ingress(lease).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(PluginEnvironmentRunnerIngressError);
    expect((error as PluginEnvironmentRunnerIngressError).failure).toEqual({ phase: "private_preview", httpStatus: 403 });
  });

  describe("quick commands", () => {
    beforeEach(() => { quickExec.enabled = true; });

    it("runs a short command without stdin as one plain exec, with no session and no status read", async () => {
      const lease = await acquire();
      const box = boxOf(lease);
      box.getStatus.mockClear();
      box.quickPlan = async () => ({ exitCode: 3, stdout: "\u0000out\n", stderr: "warn\n" });
      const result = await execute(lease, { command: "printf", args: ["it's"], timeoutMs: 30_000, cwd: "/workspace/home/paperclip/sub", env: { A: "x y" } });
      expect(result).toEqual({ exitCode: 3, signal: null, timedOut: false, stdout: "\u0000out\n", stderr: "warn\n" });
      expect(box.sessions).toHaveLength(0);
      expect(box.getStatus).not.toHaveBeenCalled();
      const [line] = box.quickCommands;
      expect(line).toContain("exec timeout -k 2 30.000 bash -lc");
      expect(line).toContain("cd -- ");
      expect(line).toContain("/workspace/home/paperclip/sub");
      expect(line).toContain("export A=");
      expect(line).toContain("export NPM_CONFIG_PREFIX=");
    });

    it("carries small stdin in the command line, and keeps the session path for large stdin and long streamed commands", async () => {
      const lease = await acquire();
      const box = boxOf(lease);
      await execute(lease, { timeoutMs: 30_000, stdin: "input" });
      expect(box.quickCommands).toHaveLength(1);
      expect(box.quickCommands[0]).toContain(Buffer.from("input").toString("base64"));
      expect(box.quickCommands[0]).toContain("base64 -d >");

      await execute(lease, { timeoutMs: 30_000, stdin: "x".repeat(64 * 1024 + 1) });
      await execute(lease, { timeoutMs: 3_600_000 });
      expect(box.quickCommands).toHaveLength(1);
      expect(box.sessions).toHaveLength(2);
    });

    it("falls back to a session when the command line would exceed one shell argument", async () => {
      const lease = await acquire();
      const box = boxOf(lease);
      await execute(lease, { timeoutMs: 30_000, args: ["x".repeat(130_000)] });
      expect(box.quickCommands).toHaveLength(0);
      expect(box.sessions).toHaveLength(1);
    });

    it("runs file-sync scripts as quick commands at their full deadline", async () => {
      const { syncTransport } = await import("./extra-hooks.js");
      const lease = await acquire();
      const box = boxOf(lease);
      box.quickPlan = async () => ({ exitCode: 0, stdout: "manifest", stderr: "" });
      const transport = syncTransport(
        { ...(await import("./core.js")).parseDriverConfig(config) },
        sdk.asSdkBox(box) as never,
        { ...base, config, lease } as never,
        { requested: false, onRequest: () => {} } as never,
        3_600_000,
      );
      expect(await transport.exec("echo export")).toEqual({ exitCode: 0, stdout: "manifest", stderr: "" });
      expect(box.quickCommands[0]).toContain("exec timeout -k 2 3600.000 bash -lc");
      expect(box.sessions).toHaveLength(0);
    });

    it("reports the box's deadline as a timeout and ends what is left of the command's session", async () => {
      const lease = await acquire();
      const box = boxOf(lease);
      box.quickPlan = async () => {
        await new Promise((resolve) => setTimeout(resolve, 80));
        return { exitCode: 124, stdout: "partial", stderr: "" };
      };
      box.members = [0];
      const result = await execute(lease, { commandTimeoutMs: 50 });
      expect(result).toMatchObject({ exitCode: null, timedOut: true, signal: "SIGTERM", stdout: "partial" });
      expect(result.stderr).toContain("Command timed out after 50ms.");
      expect(box.commands.some((command) => command.includes("ps -e -o sid=") && command.includes("4242"))).toBe(true);
    });

    it("reports exit 124 before the deadline as the command's own code", async () => {
      const lease = await acquire();
      boxOf(lease).quickPlan = async () => ({ exitCode: 124, stdout: "", stderr: "" });
      expect(await execute(lease, { timeoutMs: 30_000 })).toMatchObject({ exitCode: 124, timedOut: false, signal: null });
    });

    it("signals the command's session when a release cancels it, and the Execute fails", async () => {
      const lease = await acquire();
      const box = boxOf(lease);
      let finish!: () => void;
      box.quickPlan = () => new Promise((resolve) => { finish = () => resolve({ exitCode: 143, stdout: "", stderr: "" }); });
      box.members = [0];
      const running = execute(lease, { timeoutMs: 30_000 });
      await new Promise((resolve) => setTimeout(resolve, 10));
      const release = hooks.onEnvironmentReleaseLease!({ ...base, config, providerLeaseId: lease.providerLeaseId, leaseMetadata: lease.metadata, cancelActiveWork: true });
      await vi.waitFor(() => expect(box.commands.some((command) => command.includes('kill -s TERM -- -"$pid" "$pid"'))).toBe(true));
      finish();
      await expect(running).rejects.toThrow("was released while the command was running");
      await release;
      expect(box.status).toBe("deleted");
    });

    it("keeps signalling a cancelled command until the box has started it", async () => {
      const lease = await acquire();
      const box = boxOf(lease);
      let finish!: () => void;
      box.quickPlan = () => new Promise((resolve) => { finish = () => resolve({ exitCode: 143, stdout: "", stderr: "" }); });
      box.members = [0];
      box.pidFileMissing = 2;
      const running = execute(lease, { timeoutMs: 30_000 });
      await new Promise((resolve) => setTimeout(resolve, 10));
      const release = hooks.onEnvironmentReleaseLease!({ ...base, config, providerLeaseId: lease.providerLeaseId, leaseMetadata: lease.metadata, cancelActiveWork: true });
      const signals = () => box.commands.filter((command) => command.includes('kill -s TERM -- -"$pid" "$pid"')).length;
      await vi.waitFor(() => expect(signals()).toBe(3), { timeout: 3_000 });
      finish();
      await expect(running).rejects.toThrow("was released while the command was running");
      await release;
      expect(signals()).toBe(3);
    });

    it("ends the command's processes when the connection is lost, and passes an HTTP refusal through", async () => {
      const lease = await acquire();
      const box = boxOf(lease);
      box.members = [0];
      box.quickPlan = async () => { throw new Error("fetch failed"); };
      const lost = await execute(lease, { timeoutMs: 30_000 });
      expect(lost).toMatchObject({ exitCode: null, timedOut: false });
      expect(lost.stderr).toContain("connection to the command was lost");
      expect(box.commands.some((command) => command.includes('kill -s TERM -- -"$pid" "$pid"'))).toBe(true);

      box.quickPlan = async () => { throw new sdk.BoxError("Box not found", 404); };
      await expect(execute(lease, { timeoutMs: 30_000 })).rejects.toThrow("Box not found");
    });

    it("fails closed when it cannot read a lost command's PID file", async () => {
      const lease = await acquire();
      const box = boxOf(lease);
      box.members = [0];
      box.quickPlan = async () => { throw new Error("fetch failed"); };
      box.pidLookupFails = true;
      await expect(execute(lease, { timeoutMs: 30_000 })).rejects.toThrow("could not confirm the terminated command ended");
      expect(box.status).toBe("paused");
    });
  });
});

describe("native file sync hooks", () => {
  beforeEach(async () => {
    sync.syncIn.mockClear();
    sync.syncOut.mockClear();
    await hooks.setup!(fakeContext() as never);
  });
  const op = (targetPath: string) => [{ operationId: "op-1", files: [{ sourcePath: "/host/a", targetPath, kind: "directory" as const }] }];

  it("declares both sync hooks and concurrent syncs", async () => {
    const { default: manifest } = await import("./manifest.js");
    expect(typeof hooks.onEnvironmentSyncIn).toBe("function");
    expect(typeof hooks.onEnvironmentSyncOut).toBe("function");
    expect(manifest.environmentDrivers![0]!.sandboxCapabilities).toMatchObject({ concurrentSyncOperations: true });
  });

  it("lets inbound targets sit anywhere in the box but keeps outbound sources in the workspace", async () => {
    const lease = await acquire();
    await hooks.onEnvironmentSyncIn!({ ...base, config, lease, operations: op("/workspace/home/.claude") } as never);
    expect(sync.syncIn.mock.calls[0]![2]).toBe("/workspace/home/paperclip");
    expect(sync.syncIn.mock.calls[0]![3]).toMatchObject({ roots: ["/"] });
    await hooks.onEnvironmentSyncOut!({ ...base, config, lease, operations: op("/host/out") } as never);
    expect(sync.syncOut.mock.calls[0]![2]).toBe("/workspace/home/paperclip");
    expect((sync.syncOut.mock.calls[0]![3] as { roots?: string[] }).roots).toBeUndefined(); // the module defaults to [remoteCwd]
  });

  it("gives both directions the configured deadline, or the host's larger minimum", async () => {
    const lease = await acquire();
    const short = { ...config, timeoutMs: 5 * 60_000 };
    await hooks.onEnvironmentSyncIn!({ ...base, config: short, lease, operations: op("/workspace/home/x") } as never);
    await hooks.onEnvironmentSyncOut!({ ...base, config: short, lease, operations: op("/host/out") } as never);
    expect(sync.syncIn.mock.calls[0]![3]).toMatchObject({ timeoutMs: 5 * 60_000 });
    expect(sync.syncOut.mock.calls[0]![3]).toMatchObject({ timeoutMs: 5 * 60_000 });
    await hooks.onEnvironmentSyncOut!({ ...base, config: short, lease, operations: op("/host/out"), minimumTimeoutMs: 2 * 60 * 60_000 } as never);
    expect(sync.syncOut.mock.calls[1]![3]).toMatchObject({ timeoutMs: 2 * 60 * 60_000 });
  });

  it("pins an export to the workspace's canonical path from acquisition, kept across resumes", async () => {
    const lease = await acquire({}, { ...config, reuseLease: true });
    const box = boxOf(lease);
    expect(lease.metadata?.workspaceRealpath).toBe("/workspace/home/paperclip");
    await hooks.onEnvironmentSyncOut!({ ...base, config, lease, operations: op("/host/out") } as never);
    expect(sync.syncOut.mock.calls[0]![3]).toMatchObject({ rootRealpaths: ["/workspace/home/paperclip"] });
    // The workspace path now resolves elsewhere: a resume keeps the original pin.
    box.workspaceRealpath = "/tmp/replacement";
    await hooks.onEnvironmentReleaseLease!({ ...base, config: { ...config, reuseLease: true }, providerLeaseId: box.id });
    const resumed = await hooks.onEnvironmentResumeLease!({ ...base, config, providerLeaseId: box.id, leaseMetadata: lease.metadata });
    expect(resumed.metadata?.workspaceRealpath).toBe("/workspace/home/paperclip");
    expect(resumed.metadata?.workspaceRoot).toBe("/workspace/home/paperclip");
  });

  it("pins an export from a prepared managed workspace to the pinned root plus its relative path", async () => {
    const lease = await acquire();
    expect(lease.metadata).toMatchObject({ workspaceRoot: "/workspace/home/paperclip", workspaceRealpath: "/workspace/home/paperclip" });
    // What Paperclip's workspace preparation writes: remoteCwd moves to a child,
    // every other metadata key is kept (server/src/services/remote-workspaces.ts).
    const prepared = { ...lease, metadata: { ...lease.metadata, remoteCwd: "/workspace/home/paperclip/.paperclip-workspaces/ws-1-0-lease", remoteWorkspaceId: "ws-1" } };
    await hooks.onEnvironmentSyncOut!({ ...base, config, lease: prepared, operations: op("/host/out") } as never);
    expect(sync.syncOut.mock.calls[0]![2]).toBe("/workspace/home/paperclip/.paperclip-workspaces/ws-1-0-lease");
    expect(sync.syncOut.mock.calls[0]![3]).toMatchObject({ rootRealpaths: ["/workspace/home/paperclip/.paperclip-workspaces/ws-1-0-lease"] });
    // A workspace path outside the pinned root is refused before anything runs.
    const outside = { ...lease, metadata: { ...lease.metadata, remoteCwd: "/workspace/home/elsewhere" } };
    await expect(hooks.onEnvironmentSyncOut!({ ...base, config, lease: outside, operations: op("/host/out") } as never)).rejects.toThrow(/outside the workspace root/);
    expect(sync.syncOut).toHaveBeenCalledOnce();
  });

  it("refuses an export from a lease without a complete workspace pin, before anything runs", async () => {
    const lease = await acquire();
    const { workspaceRoot: _root, ...legacy } = lease.metadata as Record<string, unknown>; // an earlier build stored only the real path
    const { workspaceRealpath: _real, ...unpinned } = legacy;
    for (const metadata of [legacy, unpinned]) {
      await expect(hooks.onEnvironmentSyncOut!({ ...base, config, lease: { ...lease, metadata }, operations: op("/host/out") } as never))
        .rejects.toThrow(/no workspace pin/);
    }
    expect(sync.syncOut).not.toHaveBeenCalled();
  });

  it("refuses an export without a complete pin before anything can wake the box", async () => {
    const lease = await acquire();
    const box = boxOf(lease);
    box.status = "paused"; // the box paused itself while idle
    const { workspaceRoot: _root, ...legacy } = lease.metadata as Record<string, unknown>;
    await expect(hooks.onEnvironmentSyncOut!({ ...base, config, lease: { ...lease, metadata: legacy }, operations: op("/host/out") } as never))
      .rejects.toThrow(/no workspace pin/);
    expect(box.resume).not.toHaveBeenCalled();
    expect(box.status).toBe("paused");
  });

  it("refuses to replace the box's root directory", async () => {
    const lease = await acquire();
    await expect(hooks.onEnvironmentSyncIn!({ ...base, config, lease, operations: op("/") } as never)).rejects.toThrow(/root directory/);
    expect(sync.syncIn).not.toHaveBeenCalled();
  });

  it("needs a lease and refuses a box marked unsafe, including inside a transfer", async () => {
    await expect(hooks.onEnvironmentSyncIn!({ ...base, config, lease: { providerLeaseId: null }, operations: [] } as never)).rejects.toThrow(/provider lease ID/);
    vi.useFakeTimers();
    try {
      const lease = await acquire();
      const box = boxOf(lease);
      box.nextSession = { code: 0, hang: true };
      box.terminateNoop = true;
      const pause = hold(box.pause);
      const writer = execute(lease, { commandTimeoutMs: 1_000 });
      writer.catch(() => undefined);
      await vi.advanceTimersByTimeAsync(20_000);
      expect(box.pause).toHaveBeenCalledOnce();
      await expect(hooks.onEnvironmentSyncOut!({ ...base, config, lease, operations: [] } as never)).rejects.toThrow(/marked unsafe/);
      expect(sync.syncOut).not.toHaveBeenCalled();
      pause.deliver!();
      await expect(settle(writer)).rejects.toThrow("the box was paused");
    } finally {
      vi.useRealTimers();
    }
  });

  it("runs transfer scripts in the box and stops them once the box is marked unsafe", async () => {
    const lease = await acquire();
    const box = boxOf(lease);
    let transport: { exec(script: string): Promise<{ exitCode: number; stdout: string }> } | undefined;
    sync.syncIn.mockImplementationOnce(async (t: unknown) => {
      transport = t as typeof transport;
      return { operations: [] };
    });
    await hooks.onEnvironmentSyncIn!({ ...base, config, lease, operations: [] } as never);
    box.nextSession = { code: 0, stdout: "ok" };
    executionLog.mockClear();
    expect(await transport!.exec("echo ok")).toMatchObject({ exitCode: 0, stdout: "ok" });
    expect(box.sessions.at(-1)!.cmd).toBe("'bash' '-c' 'echo ok'");
    expect(executionLog).not.toHaveBeenCalled(); // transfer scripts never reach the run log
  });

  /** Starts a sync whose module runs one script through the real transport. */
  function syncRunning(lease: { providerLeaseId: string | null; metadata?: Record<string, unknown> }, timeoutMs: number) {
    sync.syncOut.mockImplementationOnce(async (t: unknown) => {
      const transport = t as { exec(script: string, opts?: { timeoutMs?: number }): Promise<{ exitCode: number }> };
      const result = await transport.exec("tar -cf - . > /tmp/scratch.tar", { timeoutMs });
      return { operations: [{ operationId: "op-1", filesTransferred: result.exitCode, bytesTransferred: 0 }] };
    });
    return hooks.onEnvironmentSyncOut!({ ...base, config, lease, operations: [] } as never);
  }

  it("does not finish a timed-out transfer script until its processes are confirmed ended", async () => {
    vi.useFakeTimers();
    try {
      const lease = await acquire();
      const box = boxOf(lease);
      box.nextSession = { code: 0, hang: true };
      box.terminateNoop = true; // the kill request returns, but the script keeps running
      box.members = [1];
      const syncing = syncRunning(lease, 1_000);
      const state = pending(syncing);
      syncing.catch(() => undefined);
      await vi.advanceTimersByTimeAsync(2_000);
      expect(state.settled).toBe(false);
      await expect(settle(syncing)).rejects.toThrow(/the box was paused/);
      expect(box.pause).toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("reports a transfer script that was ended at its deadline as exit 124", async () => {
    vi.useFakeTimers();
    try {
      const lease = await acquire();
      const box = boxOf(lease);
      box.nextSession = { code: 0, hang: true };
      box.members = [0];
      const result = await settle(syncRunning(lease, 1_000));
      expect(result.operations[0]!.filesTransferred).toBe(124);
      expect(box.sessions.at(-1)!.terminate).toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("ends a running transfer script when a cancelling release arrives, and starts no further work", async () => {
    const lease = await acquire();
    const box = boxOf(lease);
    box.nextSession = { code: 0, hang: true };
    box.members = [0];
    let afterwards: Promise<unknown> | undefined;
    sync.syncOut.mockImplementationOnce(async (t: unknown) => {
      const transport = t as { exec(script: string): Promise<unknown>; readRange(p: string, o: number, l: number): Promise<unknown> };
      await transport.exec("sleep infinity").catch(() => undefined);
      afterwards = transport.readRange("/tmp/x", 0, 1);
      afterwards.catch(() => undefined);
      return { operations: [] };
    });
    const syncing = hooks.onEnvironmentSyncOut!({ ...base, config, lease, operations: [] } as never);
    syncing.catch(() => undefined);
    await vi.waitFor(() => expect(box.sessions).toHaveLength(1));
    const releasing = hooks.onEnvironmentReleaseLease!({ ...base, config, providerLeaseId: lease.providerLeaseId, cancelActiveWork: true });
    await vi.waitFor(() => expect(box.sessions[0]!.terminate).toHaveBeenCalled());
    await vi.waitFor(() => expect(afterwards).toBeDefined());
    await expect(afterwards).rejects.toThrow(/released during the file sync/);
    expect(await releasing).toMatchObject({ state: "destroyed" });
  });

  it("makes a release wait for a running sync", async () => {
    const lease = await acquire();
    let finish!: () => void;
    sync.syncOut.mockImplementationOnce(() => new Promise((resolve) => { finish = () => resolve({ operations: [] }); }));
    const syncing = hooks.onEnvironmentSyncOut!({ ...base, config, lease, operations: [] } as never);
    await vi.waitFor(() => expect(sync.syncOut).toHaveBeenCalled());
    const releasing = hooks.onEnvironmentReleaseLease!({ ...base, config, providerLeaseId: lease.providerLeaseId });
    const released = pending(releasing);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(released.settled).toBe(false);
    finish();
    await syncing;
    expect(await releasing).toMatchObject({ state: "destroyed" });
  });
});
