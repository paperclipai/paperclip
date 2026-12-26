import { beforeEach, describe, expect, it, vi } from "vitest";

const LONG_RESPONSE = [
  ...Array.from({ length: 40 }, (_, index) => `Finding ${index + 1}: the run checked this part of the work and recorded the result.`),
  "DISPOSITION: DONE",
].join("\n");

const processResult = vi.hoisted(() => ({
  exitCode: 0 as number | null,
  stdout: "",
}));

vi.mock("@paperclipai/adapter-utils/server-utils", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@paperclipai/adapter-utils/server-utils")>();
  return {
    ...actual,
    runChildProcess: vi.fn(async () => ({
      exitCode: processResult.exitCode,
      signal: null,
      timedOut: false,
      stdout: processResult.stdout,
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

function buildContext() {
  return {
    runId: "test-run-1",
    agent: {
      id: "agent-1",
      companyId: "company-1",
      name: "Hermes",
      adapterType: "hermes_local",
      adapterConfig: {},
    },
    runtime: {
      sessionId: null,
      sessionParams: null,
      sessionDisplayId: null,
      taskKey: null,
    },
    config: {
      command: "/usr/bin/hermes",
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
  } as unknown as Parameters<typeof execute>[0];
}

describe("hermes_local execute — final response", () => {
  beforeEach(() => {
    processResult.exitCode = 0;
    processResult.stdout = `${LONG_RESPONSE}\n\nsession_id: 20261221_120000_abcdef`;
  });

  it("marks the complete response as final when it is longer than the summary preview", async () => {
    expect(LONG_RESPONSE.length).toBeGreaterThan(2000);

    const result = await execute(buildContext());

    expect(result.summary).toHaveLength(2000);
    expect(result.resultJson?.finalResponse).toEqual({
      disposition: "final",
      text: LONG_RESPONSE,
    });
  });

  it("does not mark a final response when Hermes exits with an error", async () => {
    processResult.exitCode = 1;

    const result = await execute(buildContext());

    expect(result.errorMessage).toBe("Hermes exited with code 1");
    expect(result.resultJson).not.toHaveProperty("finalResponse");
  });
});
