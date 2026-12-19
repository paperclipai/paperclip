import type { ExecFileException } from "node:child_process";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

type Callback = (error: ExecFileException | null, stdout: string) => void;
type Reply = { delayMs: number; stdout?: string; error?: string };

const state = vi.hoisted(() => ({
  reply: (_command: string, _args: string[]): Reply => ({ delayMs: 0 }),
  calls: [] as { command: string; args: string[] }[],
  warn: vi.fn(),
}));

vi.mock("node:child_process", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:child_process")>()),
  execFile: (command: string, args: string[], options: { timeout: number }, callback: Callback) => {
    state.calls.push({ command, args });
    const reply = state.reply(command, args);
    if (reply.delayMs > options.timeout) {
      setTimeout(() => callback(Object.assign(new Error("timed out"), { killed: true, signal: "SIGTERM" as const }), ""),
        options.timeout);
    } else if (reply.error) {
      setTimeout(() => callback(Object.assign(new Error("spawn failed"), { code: reply.error }), ""), reply.delayMs);
    } else {
      setTimeout(() => callback(null, reply.stdout ?? ""), reply.delayMs);
    }
    return {};
  },
}));
vi.mock("../middleware/logger.js", () => ({ logger: { warn: state.warn } }));

import {
  createLocalAgentProcessBoundary,
  defaultLocalProcessInspector,
} from "../middleware/local-agent-process-boundary.js";

const SERVER_PID = 900;
const OPERATOR_PID = 4242;
const socket = { remoteAddress: "127.0.0.1", remotePort: 51000, localAddress: "127.0.0.1", localPort: 3100 };
const netstat = [
  "Active Internet connections (including servers)",
  "Proto Recv-Q Send-Q  Local Address          Foreign Address        (state)      rxbytes txbytes rhiwat shiwat process:pid state options",
  `tcp4       0      0  127.0.0.1.51000        127.0.0.1.3100         ESTABLISHED  0 0 408300 146988 curl:${OPERATOR_PID} 00002 00000000`,
].join("\n");

function hostReply(psDelayMs: number) {
  return (command: string, args: string[]): Reply => {
    if (command === "netstat") return { delayMs: 50, stdout: netstat };
    if (args[0] === "-axo") return { delayMs: psDelayMs, stdout: `${SERVER_PID} 1\n${OPERATOR_PID} 1\n` };
    return { delayMs: psDelayMs, stdout: `${OPERATOR_PID} /usr/bin/curl HOME=/Users/operator\n` };
  };
}

function darwinBoundary() {
  return createLocalAgentProcessBoundary({
    inspector: defaultLocalProcessInspector("darwin"),
    serverPid: SERVER_PID,
    serverEnvironment: {},
  });
}

async function classifyWithin(ms: number) {
  const result = darwinBoundary().classify({ ...socket });
  await vi.advanceTimersByTimeAsync(ms);
  return result;
}

describe("macOS process lookups on a loaded host", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    state.calls = [];
    state.warn.mockReset();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("keeps board access for an operator process when ps takes 6 s to answer", async () => {
    state.reply = hostReply(6_000);
    expect(await classifyWithin(60_000)).toBe("operator");
    expect(state.warn).not.toHaveBeenCalled();
  });

  it("refuses board access and logs the lookup when ps does not answer in time", async () => {
    state.reply = hostReply(120_000);
    expect(await classifyWithin(300_000)).toBe("agent_run");
    expect(state.warn).toHaveBeenCalledWith(
      expect.objectContaining({ command: "ps", timedOut: true }),
      expect.stringContaining("process lookup"),
    );
    const psCalls = state.calls.filter((call) => call.command === "ps").length;
    expect(psCalls).toBe(2);
  });

  it("retries a lookup that fails without timing out, once", async () => {
    let failures = 0;
    const host = hostReply(10);
    state.reply = (command, args) => {
      if (command === "ps" && args[0] === "-E" && failures < 1) {
        failures += 1;
        return { delayMs: 10, error: "EAGAIN" };
      }
      return host(command, args);
    };
    expect(await classifyWithin(5_000)).toBe("operator");
    expect(state.warn).toHaveBeenCalledWith(
      expect.objectContaining({ command: "ps", timedOut: false, code: "EAGAIN", attempt: 1 }),
      expect.stringContaining("process lookup"),
    );
  });

  it("refuses board access and logs the lookup when netstat does not answer in time", async () => {
    const host = hostReply(10);
    state.reply = (command, args) => command === "netstat" ? { delayMs: 120_000, stdout: netstat } : host(command, args);
    expect(await classifyWithin(300_000)).toBe("agent_run");
    expect(state.warn).toHaveBeenCalledWith(
      expect.objectContaining({ command: "netstat", timedOut: true }),
      expect.stringContaining("process lookup"),
    );
    expect(state.calls.filter((call) => call.command === "netstat")).toHaveLength(1);
  });

  it("refuses board access when netstat fails on its retry too", async () => {
    const host = hostReply(10);
    state.reply = (command, args) => command === "netstat" ? { delayMs: 10, error: "EAGAIN" } : host(command, args);
    expect(await classifyWithin(5_000)).toBe("agent_run");
    expect(state.calls.filter((call) => call.command === "netstat")).toHaveLength(2);
  });

  it("still reports a netstat without a process:pid column as unsupported", async () => {
    const host = hostReply(10);
    state.reply = (command, args) =>
      command === "netstat" ? { delayMs: 10, stdout: netstat.replace("process:pid", "pid") } : host(command, args);
    expect(await classifyWithin(5_000)).toBe("unsupported");
    expect(state.warn).not.toHaveBeenCalledWith(expect.anything(), expect.stringContaining("process lookup"));
  });

  it("refuses board access when a failing lookup fails again on its retry", async () => {
    const host = hostReply(10);
    state.reply = (command, args) =>
      command === "ps" && args[0] === "-E" ? { delayMs: 10, error: "EAGAIN" } : host(command, args);
    expect(await classifyWithin(5_000)).toBe("agent_run");
    expect(state.calls.filter((call) => call.args[0] === "-E")).toHaveLength(2);
    expect(state.warn).toHaveBeenCalledTimes(2);
  });
});
