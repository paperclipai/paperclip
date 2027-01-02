import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@paperclipai/adapter-utils/server-utils", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@paperclipai/adapter-utils/server-utils")>();
  return { ...actual, runChildProcess: vi.fn() };
});

import { execute } from "./execute.js";
import * as serverUtils from "@paperclipai/adapter-utils/server-utils";

const SAVED_SESSION = "20261224_093000_a1b2c3";
const NEW_SESSION = "20261224_101500_d4e5f6";
const REFUSAL =
  "Error: Resume retains gateway session policy; creation overrides are unsupported on resume. " +
  "-m/--model differs from this session's launch: resume without it and use /model after resuming to switch.\n";

interface Child {
  stdout?: string;
  stderr?: string;
  exitCode?: number | null;
  timedOut?: boolean;
  signal?: string | null;
}

async function run(session: string | null, child: Child) {
  vi.mocked(serverUtils.runChildProcess).mockResolvedValueOnce({
    exitCode: child.exitCode === undefined ? 0 : child.exitCode,
    signal: child.signal ?? null,
    timedOut: child.timedOut ?? false,
    stdout: child.stdout ?? "",
    stderr: child.stderr ?? "",
    pid: null,
    startedAt: null,
  } as never);
  const result = await execute({
    runId: "run-1",
    agent: { id: "agent-1", companyId: "company-1", name: "Hermes", adapterType: "hermes_local", adapterConfig: {} },
    runtime: {
      sessionId: session,
      sessionParams: session ? { sessionId: session } : null,
      sessionDisplayId: null,
      taskKey: "issue-1",
    },
    config: { command: "/usr/bin/hermes", model: "new-model", provider: "anthropic", timeoutSec: 60, graceSec: 5, quiet: true },
    context: { issueId: "issue-1", wakeReason: "issue_commented", paperclipWake: null },
    onLog: vi.fn(async () => undefined),
    onMeta: vi.fn(async () => undefined),
    onSpawn: vi.fn(async () => undefined),
  } as never);
  const args = vi.mocked(serverUtils.runChildProcess).mock.calls.at(-1)![2];
  return { result, args };
}

describe("hermes refused resume", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("fails the run and clears the saved session", async () => {
    const { result, args } = await run(SAVED_SESSION, { exitCode: 2, stderr: REFUSAL });
    expect(args).toEqual(expect.arrayContaining(["--resume", SAVED_SESSION]));
    expect(result.exitCode).toBe(2);
    expect(result.errorMessage).toContain("creation overrides are unsupported on resume");
    expect(result.clearSession).toBe(true);
    expect(result.sessionParams).toBeUndefined();
  });

  it("keeps a session that resumes", async () => {
    const { result } = await run(SAVED_SESSION, { stdout: `Done.\n\nsession_id: ${SAVED_SESSION}\n` });
    expect(result.clearSession).toBeFalsy();
    expect(result.sessionParams).toEqual({ sessionId: SAVED_SESSION });
  });

  it.each<[string, Child]>([
    ["a provider failure", { exitCode: 1, stderr: "Error: 529 the API is overloaded\n" }],
    ["a different usage error", { exitCode: 2, stderr: "hermes chat: error: unrecognized arguments: --other\n" }],
    ["the refusal text with another exit code", { exitCode: 1, stderr: REFUSAL }],
    ["the refusal text in a run that timed out", { exitCode: null, timedOut: true, stderr: REFUSAL }],
    ["the refusal text in a run that was stopped", { exitCode: null, signal: "SIGTERM", stderr: REFUSAL }],
    ["the refusal text in the agent reply", { exitCode: 2, stdout: REFUSAL, stderr: "Error: boom\n" }],
  ])("keeps the saved session after %s", async (_label, child) => {
    const { result } = await run(SAVED_SESSION, child);
    expect(result.clearSession).toBeFalsy();
  });

  it("does not clear anything when the run had no saved session", async () => {
    const { result, args } = await run(null, { exitCode: 2, stderr: REFUSAL });
    expect(args).not.toContain("--resume");
    expect(result.clearSession).toBeFalsy();
  });

  it("saves the session of the fresh run that follows", async () => {
    const { result, args } = await run(null, { stdout: `Done.\n\nsession_id: ${NEW_SESSION}\n` });
    expect(args).not.toContain("--resume");
    expect(result.sessionParams).toEqual({ sessionId: NEW_SESSION });
  });
});
