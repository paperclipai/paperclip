/**
 * Regression test for Hermes resume arguments.
 *
 * Hermes freezes the creation flags of a session. A resume that re-sends
 * creation flags fails when the flags differ from the frozen launch policy.
 * A resumed run must send only the query, the quiet flag, and --resume.
 * A fresh run must still send the creation flags.
 *
 * @see https://github.com/paperclipai/paperclip/issues/18316
 */

import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@paperclipai/adapter-utils/server-utils", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@paperclipai/adapter-utils/server-utils")>();
  return {
    ...actual,
    runChildProcess: vi.fn(async () => ({
      exitCode: 0,
      signal: null,
      timedOut: false,
      stdout: "",
      stderr: "",
    })),
  };
});

vi.mock("node:fs/promises", () => ({
  readFile: vi.fn(async () => ""),
  writeFile: vi.fn(async () => undefined),
  mkdir: vi.fn(async () => undefined),
  rm: vi.fn(async () => undefined),
  access: vi.fn(async () => undefined),
  readdir: vi.fn(async () => []),
  stat: vi.fn(async () => ({ isFile: () => true, isDirectory: () => false })),
}));

import { execute } from "./execute.js";
import * as serverUtils from "@paperclipai/adapter-utils/server-utils";

const CREATION_FLAGS = ["-m", "--provider", "-t", "--max-turns", "-w", "--checkpoints", "--source", "--yolo"];

function makeCtx(sessionId: string | null) {
  return {
    runId: "resume-args-run",
    agent: {
      id: "agent-1",
      companyId: "company-1",
      name: "Hermes",
      adapterType: "hermes_local",
      adapterConfig: {},
    },
    runtime: {
      sessionId: null,
      sessionParams: sessionId ? { sessionId } : null,
      sessionDisplayId: null,
      taskKey: "issue-1",
    },
    config: {
      command: "/usr/bin/hermes",
      provider: "openrouter",
      model: "fixture-model",
      toolsets: "code",
      maxTurnsPerRun: 17,
      worktreeMode: true,
      checkpoints: true,
      quiet: true,
      timeoutSec: 60,
      graceSec: 5,
    },
    context: {
      issueId: "issue-1",
      wakeReason: "manual",
      paperclipWake: null,
    },
    onLog: vi.fn(async () => undefined),
    onMeta: vi.fn(async () => undefined),
    onSpawn: vi.fn(async () => undefined),
  } as any;
}

function lastArgs(): string[] {
  return vi.mocked(serverUtils.runChildProcess).mock.calls.at(-1)![2] as string[];
}

describe("hermes-local resume arguments", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("omits creation flags when it resumes a stored session", async () => {
    await execute(makeCtx("stored-session-1"));
    const args = lastArgs();

    expect(args).toContain("--resume");
    expect(args).toContain("stored-session-1");
    for (const flag of CREATION_FLAGS) {
      expect(args).not.toContain(flag);
    }
  });

  it("sends creation flags when it starts a fresh session", async () => {
    await execute(makeCtx(null));
    const args = lastArgs();

    expect(args).not.toContain("--resume");
    for (const flag of CREATION_FLAGS) {
      expect(args).toContain(flag);
    }
  });
});
