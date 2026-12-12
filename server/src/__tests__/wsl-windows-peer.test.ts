import { beforeEach, describe, expect, it, vi } from "vitest";
import { createLocalAgentProcessBoundary, defaultLocalProcessInspector } from "../middleware/local-agent-process-boundary.js";

const { readTable, execute } = vi.hoisted(() => ({
  readTable: vi.fn<(file: string) => Promise<string>>(),
  execute: vi.fn<(command: string, args: string[]) => string | null>(),
}));

vi.mock("node:fs/promises", async (importOriginal) => ({
  ...await importOriginal<typeof import("node:fs/promises")>(),
  readFile: readTable,
  readdir: async () => [],
}));

vi.mock("node:child_process", async (importOriginal) => ({
  ...await importOriginal<typeof import("node:child_process")>(),
  execFile(command: string, args: string[], _options: unknown, done: (err: Error | null, out: string) => void) {
    const result = execute(command, args);
    done(result === null ? new Error("Host lookup failed") : null, result ?? "");
  },
}));

const env = { WSL_INTEROP: "/run/WSL/interop", PAPERCLIP_WSL_TRUSTED_PROCESS: "1234:133701234567890123" };
const socket = { remoteAddress: "127.0.0.1", remotePort: 54321, localAddress: "127.0.0.1", localPort: 3100 };

function inspector(environment: NodeJS.ProcessEnv = env) {
  return defaultLocalProcessInspector("linux", environment)!;
}

describe("Windows loopback clients of a local_trusted server in WSL", () => {
  beforeEach(() => {
    readTable.mockReset().mockResolvedValue("header\n");
    execute.mockReset().mockReturnValueOnce("mirrored\n").mockReturnValue("54321:3100\r\n");
  });

  it("accepts only the exact client and server endpoints in a batch", async () => {
    const owners = await inspector().findPeerPids([
      socket,
      { ...socket, remotePort: 54322 },
      { ...socket, localPort: 3101 },
      { ...socket, remoteAddress: "192.0.2.1" },
      { ...socket, localAddress: "192.0.2.1" },
      { ...socket, remoteAddress: "::1", localAddress: "::1" },
    ]);
    expect(owners).toEqual(["windows_operator", null, null, null, null, null]);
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
    execute.mockReturnValueOnce("mirrored").mockReturnValue(null);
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
    expect(await inspector(environment).findPeerPids([socket])).toEqual([null]);
    expect(execute).not.toHaveBeenCalled();
  });

  it.each(["nat", "virtioproxy", null])("requires mirrored networking (%s)", async (mode) => {
    execute.mockReset().mockReturnValue(mode);
    expect(await inspector().findPeerPids([socket])).toEqual([null]);
    expect(execute).toHaveBeenCalledTimes(1);
  });

  it.each([null, "", "3100:54321", "54321:3100\ninvalid"])("denies an unverified host response (%#)", async (out) => {
    execute.mockReturnValue(out);
    expect(await inspector().findPeerPids([socket])).toEqual([null]);
  });

  it.each(["0", "222"])("does not override a Linux client with an unreadable owner (inode %s)", async (inode) => {
    readTable.mockResolvedValueOnce(`header\n1: 0100007F:D431 0100007F:0C1C 01 0 0 0 1000 0 ${inode}\n`);
    expect(await inspector().findPeerPids([socket])).toEqual([null]);
    expect(execute).not.toHaveBeenCalled();
  });

  it("keeps Linux ownership authoritative in a mixed batch", async () => {
    readTable.mockResolvedValueOnce("header\n1: 0100007F:D431 0100007F:0C1C 01 0 0 0 1000 0 222\n");
    execute.mockReturnValue("54321:3100\r\n54322:3100\r\n");
    expect(await inspector().findPeerPids([socket, { ...socket, remotePort: 54322 }]))
      .toEqual([null, "windows_operator"]);
  });

  it("requires both Linux tables for the host check and fails closed when both are missing", async () => {
    readTable.mockRejectedValueOnce(new Error("unreadable"));
    expect(await inspector().findPeerPids([socket])).toEqual([null]);
    readTable.mockRejectedValue(new Error("unreadable"));
    expect(await inspector().findPeerPids([socket])).toEqual([null]);
    expect(await inspector({}).findPeerPids([socket])).toBe("unsupported");
    expect(execute).not.toHaveBeenCalled();
  });
});
