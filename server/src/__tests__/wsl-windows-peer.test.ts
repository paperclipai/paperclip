import { setImmediate } from "node:timers/promises";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createLocalAgentProcessBoundary,
  defaultLocalProcessInspector,
  type LocalPeerEndpoints,
} from "../middleware/local-agent-process-boundary.js";

const { readTable, execute, spawnHelper, stopHelper, send } = vi.hoisted(() => ({
  readTable: vi.fn<(file: string) => Promise<string>>(),
  execute: vi.fn<(command: string, args: string[]) => string | null | Promise<string>>(),
  spawnHelper: vi.fn(),
  stopHelper: vi.fn(),
  send: vi.fn(),
}));

vi.mock("node:fs/promises", async (importOriginal) => ({
  ...await importOriginal<typeof import("node:fs/promises")>(),
  readFile: readTable,
  readdir: async (path: string) => path === `/proc/${process.pid}/fd` ? ["7"] : [],
  readlink: async () => "socket:[333]",
}));

vi.mock("node:child_process", async (importOriginal) => {
  const { EventEmitter } = await import("node:events");
  return {
    ...await importOriginal<typeof import("node:child_process")>(),
    execFile(command: string, args: string[], _options: unknown, done: (err: Error | null, out: string) => void) {
      void Promise.resolve(execute(command, args)).then((result) =>
        done(result === null ? new Error("Host lookup failed") : null, result ?? ""));
    },
    spawn(command: string, args: string[]) {
      spawnHelper(command, args);
      const child = new EventEmitter();
      const stdout = new EventEmitter();
      const stdin = Object.assign(new EventEmitter(), {
        destroy() {},
        write(line: string) {
          send(line);
          const tag = line.split("|")[0];
          void Promise.resolve(execute(command, args)).then((output) => {
            if (output === null) child.emit("close");
            else stdout.emit("data", Buffer.from(`${tag}|${output.trim()}\r\n`));
          });
        },
      });
      return Object.assign(child, { stdout, stdin, unref() {}, kill: stopHelper });
    },
  };
});

const env = { WSL_INTEROP: "/run/WSL/interop", PAPERCLIP_WSL_TRUSTED_PROCESS: "1234:133701234567890123" };
const socket = { remoteAddress: "127.0.0.1", remotePort: 54321, localAddress: "127.0.0.1", localPort: 3100 };

function inspector(environment: NodeJS.ProcessEnv = env) {
  return defaultLocalProcessInspector("linux", environment)!;
}

function classify(sockets: LocalPeerEndpoints[], environment: NodeJS.ProcessEnv = env) {
  const boundary = createLocalAgentProcessBoundary({ inspector: inspector(environment) });
  return Promise.all(sockets.map((client) => boundary.classify(client)));
}

describe("Windows loopback clients of a local_trusted server in WSL", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    readTable.mockReset().mockResolvedValue("header\n");
    execute.mockReset().mockReturnValueOnce("mirrored\n").mockReturnValue("54321:3100\r\n");
  });
  afterEach(() => { vi.useRealTimers(); });

  it("accepts only the exact client and server endpoints in a batch", async () => {
    const results = await classify([
      socket,
      { ...socket, remotePort: 54322 },
      { ...socket, localPort: 3101 },
      { ...socket, remoteAddress: "192.0.2.1" },
      { ...socket, localAddress: "192.0.2.1" },
      { ...socket, remoteAddress: "::1", localAddress: "::1" },
    ]);
    expect(results).toEqual(["operator", "agent_run", "agent_run", "agent_run", "agent_run", "agent_run"]);
    expect(execute).toHaveBeenCalledTimes(2);
    expect(execute).toHaveBeenCalledWith("/usr/bin/wslinfo", ["--networking-mode"]);
    expect(execute.mock.calls[1]![1].at(-1)).toContain("-OwningProcess 1234");
    expect(execute.mock.calls[1]![1].at(-1)).toContain("133701234567890123L");
  });

  it("keeps the Windows identity out of the Linux process tree and caches only this socket", async () => {
    const linux = inspector();
    const ancestry = vi.spyOn(linux, "ancestries");
    const boundary = createLocalAgentProcessBoundary({ inspector: linux });
    const client = { ...socket, remoteAddress: "::ffff:127.0.0.1", localAddress: "::ffff:127.0.0.1" };
    expect(await boundary.grantsImplicitBoard(client)).toBe(true);
    expect(await boundary.classify(client)).toBe("operator");
    expect(ancestry).not.toHaveBeenCalled();
    expect(execute).toHaveBeenCalledTimes(2);
    execute.mockReturnValue(null);
    expect(await boundary.grantsImplicitBoard({ ...client })).toBe(false);
  });

  it.each([
    {},
    { WSL_INTEROP: env.WSL_INTEROP },
    { PAPERCLIP_WSL_TRUSTED_PROCESS: env.PAPERCLIP_WSL_TRUSTED_PROCESS },
    { ...env, PAPERCLIP_WSL_TRUSTED_PROCESS: "1234" },
    { ...env, PAPERCLIP_WSL_TRUSTED_PROCESS: "1234:5678 extra" },
    { ...env, PAPERCLIP_WSL_TRUSTED_PROCESS: "4294967296:123" },
    { ...env, PAPERCLIP_WSL_TRUSTED_PROCESS: "1234:9999999999999999999" },
  ])("does not run a host command without interop and a valid process identity (%#)", async (environment) => {
    expect(await classify([socket], environment)).toEqual(["agent_run"]);
    expect(execute).not.toHaveBeenCalled();
  });

  it.each(["nat", "virtioproxy", null])("requires mirrored networking (%s)", async (mode) => {
    execute.mockReset().mockReturnValue(mode);
    expect(await classify([socket])).toEqual(["agent_run"]);
    expect(execute).toHaveBeenCalledTimes(1);
  });

  it.each([null, "", "3100:54321", "54321:3100\ninvalid"])("denies an unverified host response (%#)", async (out) => {
    execute.mockReturnValue(out);
    expect(await classify([socket])).toEqual(["agent_run"]);
  });

  it.each(["0", "222"])("does not override a Linux client with an unreadable owner (inode %s)", async (inode) => {
    readTable.mockResolvedValueOnce(`header\n1: 0100007F:D431 0100007F:0C1C 01 0 0 0 1000 0 ${inode}\n`);
    expect(await classify([socket])).toEqual(["agent_run"]);
    expect(execute).not.toHaveBeenCalled();
  });

  it("keeps Linux ownership authoritative in a mixed batch", async () => {
    readTable.mockResolvedValueOnce("header\n1: 0100007F:D431 0100007F:0C1C 01 0 0 0 1000 0 222\n");
    execute.mockReturnValue("54321:3100,54322:3100\r\n");
    expect(await classify([socket, { ...socket, remotePort: 54322 }]))
      .toEqual(["agent_run", "operator"]);
  });

  it("finishes same-batch and later Linux checks while the Windows lookup is pending", async () => {
    readTable.mockImplementation(async (file) => file === "/proc/net/tcp"
      ? "header\n1: 0100007F:D432 0100007F:0C1C 01 0 0 0 1000 0 333\n"
      : "header\n");
    let release!: (output: string) => void;
    execute.mockReturnValueOnce(new Promise<string>((resolve) => { release = resolve; }));
    const linux = inspector();
    const scans = vi.spyOn(linux, "findPeerPids");
    const boundary = createLocalAgentProcessBoundary({ inspector: linux });
    const local = { ...socket, remotePort: 54322 };
    const windows = boundary.classify(socket);
    const sameBatch = boundary.classify(local);
    try {
      // Drain all mocked I/O except the deliberately held PowerShell response.
      await setImmediate();
      expect(execute).toHaveBeenCalledTimes(2);
      const later = boundary.classify({ ...local });
      expect(await Promise.race([Promise.all([sameBatch, later]), setImmediate("blocked")]))
        .toEqual(["operator", "operator"]);
      expect(scans.mock.calls[0]![0]).toEqual([socket, local]);
      expect(await Promise.race([windows, setImmediate("pending")])).toBe("pending");
    } finally {
      release("54321:3100\r\n");
    }
    expect(await windows).toBe("operator");
  });

  it("requires both Linux tables for the host check and fails closed when both are missing", async () => {
    readTable.mockRejectedValueOnce(new Error("unreadable"));
    expect(await inspector().findPeerPids([socket])).toEqual([null]);
    readTable.mockRejectedValue(new Error("unreadable"));
    expect(await inspector().findPeerPids([socket])).toEqual([null]);
    expect(await inspector({}).findPeerPids([socket])).toBe("unsupported");
    expect(execute).not.toHaveBeenCalled();
  });

  it("bounds outstanding host checks before starting more work", async () => {
    let release!: (output: string) => void;
    execute.mockReturnValueOnce(new Promise<string>((resolve) => { release = resolve; }));
    const boundary = createLocalAgentProcessBoundary({ inspector: inspector() });
    const pending = Array.from({ length: 64 }, (_, index) =>
      boundary.classify({ ...socket, remotePort: socket.remotePort + index }));
    try {
      await setImmediate();
      const excess = boundary.classify({ ...socket, remotePort: 55000 });
      expect(await Promise.race([excess, setImmediate("blocked")])).toBe("agent_run");
      expect(execute).toHaveBeenCalledTimes(2);
    } finally {
      release("54321:3100\r\n");
    }
    expect((await Promise.all(pending)).filter((result) => result === "operator")).toHaveLength(1);
  });

  it("expires denials and never uses a cached positive result for a new socket", async () => {
    vi.useFakeTimers();
    const boundary = createLocalAgentProcessBoundary({ inspector: inspector() });
    const denied = { ...socket, remotePort: 54323 };
    expect(await boundary.grantsImplicitBoard(denied)).toBe(false);
    expect(await boundary.grantsImplicitBoard({ ...denied })).toBe(false);
    const trusted = boundary.grantsImplicitBoard(socket);
    await vi.advanceTimersByTimeAsync(499);
    expect(send).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(await trusted).toBe(true);
    execute.mockReturnValue("54323:3100");
    await vi.advanceTimersByTimeAsync(501);
    expect(await boundary.grantsImplicitBoard({ ...denied })).toBe(true);
    const fresh = boundary.grantsImplicitBoard({ ...socket });
    await vi.advanceTimersByTimeAsync(501);
    expect(await fresh).toBe(false);
    expect(spawnHelper).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledTimes(4);
    await vi.advanceTimersByTimeAsync(30_001);
    expect(stopHelper).toHaveBeenCalledTimes(1);
  });

  it("limits target ports and passes only numeric ports over stdin", async () => {
    const results = await classify(Array.from({ length: 5 }, (_, index) => ({ ...socket, localPort: 3100 + index })));
    expect(send).toHaveBeenCalledExactlyOnceWith("1|3100,3101,3102,3103\n");
    expect(results).toEqual(["operator", "agent_run", "agent_run", "agent_run", "agent_run"]);
  });

  it("serves an already verified socket while another Windows check is pending", async () => {
    vi.useFakeTimers();
    const boundary = createLocalAgentProcessBoundary({ inspector: inspector() });
    expect(await boundary.grantsImplicitBoard(socket)).toBe(true);
    let release!: (output: string) => void;
    execute.mockReturnValueOnce(new Promise<string>((resolve) => { release = resolve; }));
    const other = boundary.grantsImplicitBoard({ ...socket, remotePort: 54323 });
    await vi.advanceTimersByTimeAsync(501);
    expect(send).toHaveBeenCalledTimes(2);
    expect(await Promise.race([boundary.grantsImplicitBoard(socket), setImmediate("blocked")])).toBe(true);
    release("");
    expect(await other).toBe(false);
  });

  it("stops an unresponsive helper, denies queued work and backs off before restarting", async () => {
    vi.useFakeTimers();
    let release!: (output: string) => void;
    execute.mockReturnValueOnce(new Promise<string>((resolve) => { release = resolve; }));
    const boundary = createLocalAgentProcessBoundary({ inspector: inspector() });
    const active = boundary.grantsImplicitBoard(socket);
    await vi.advanceTimersByTimeAsync(100);
    const later = boundary.grantsImplicitBoard({ ...socket, remotePort: 54322 });
    await vi.advanceTimersByTimeAsync(4900);
    expect(await Promise.all([active, later])).toEqual([false, false]);
    expect(stopHelper).toHaveBeenCalledTimes(1);
    expect(await boundary.grantsImplicitBoard({ ...socket })).toBe(false);
    expect(send).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(5001);
    execute.mockReturnValueOnce("mirrored");
    const retry = boundary.grantsImplicitBoard({ ...socket });
    release("54321:3100");
    expect(await retry).toBe(true);
    expect(spawnHelper).toHaveBeenCalledTimes(2);
  });

  it("includes time waiting for the previous batch in each connection's budget", async () => {
    vi.useFakeTimers();
    let release!: (output: string) => void;
    execute.mockReturnValueOnce(new Promise<string>((resolve) => { release = resolve; }))
      .mockReturnValueOnce(new Promise<string>(() => {}));
    const boundary = createLocalAgentProcessBoundary({ inspector: inspector() });
    const first = boundary.grantsImplicitBoard(socket);
    await vi.advanceTimersByTimeAsync(100);
    const next = boundary.grantsImplicitBoard({ ...socket, remotePort: 54322 });
    await vi.advanceTimersByTimeAsync(4400);
    release("54321:3100");
    expect(await first).toBe(true);
    await vi.advanceTimersByTimeAsync(2100);
    expect(await next).toBe(false);
    expect(stopHelper).toHaveBeenCalledTimes(1);
    expect(spawnHelper).toHaveBeenCalledTimes(1);
  });

  it("discards an oversized reply and never trusts a partial result", async () => {
    execute.mockReturnValue("54321:3100,".repeat(500) + "54321:3100");
    expect(await classify([socket])).toEqual(["agent_run"]);
    expect(stopHelper).toHaveBeenCalledTimes(1);
  });
});
