import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@paperclipai/adapter-utils/server-utils", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@paperclipai/adapter-utils/server-utils")>();
  return { ...actual, runChildProcess: vi.fn() };
});

import { execute } from "./execute.js";
import * as serverUtils from "@paperclipai/adapter-utils/server-utils";

const SESSION_ID = "20261224_093000_a1b2c3";
const TITLE = "Investigate the gateway shutdown error";
const EXIT_LINE = `\nsession_id: ${SESSION_ID}\n`;

const banner = (title: string | null, users = 2, total = 164) =>
  `↻ Resumed session ${SESSION_ID}${title === null ? "" : ` "${title}"`} ` +
  `(${users} user message${users === 1 ? "" : "s"}, ${total} total messages)\n`;

async function run(child: {
  stderr: string;
  exitCode?: number | null;
  timedOut?: boolean;
  signal?: string | null;
}) {
  vi.mocked(serverUtils.runChildProcess).mockResolvedValueOnce({
    exitCode: child.exitCode === undefined ? 0 : child.exitCode,
    signal: child.signal ?? null,
    timedOut: child.timedOut ?? false,
    stdout: "Done.\n",
    stderr: child.stderr,
    pid: null,
    startedAt: null,
  } as never);
  return execute({
    runId: "run-1",
    agent: { id: "agent-1", companyId: "company-1", name: "Hermes", adapterType: "hermes_local", adapterConfig: {} },
    runtime: {
      sessionId: SESSION_ID,
      sessionParams: { sessionId: SESSION_ID },
      sessionDisplayId: null,
      taskKey: null,
    },
    config: { command: "/usr/bin/hermes", model: "test-model", provider: "anthropic", timeoutSec: 60, graceSec: 5, quiet: true },
    context: { issueId: "issue-1", wakeReason: "issue_commented", paperclipWake: null },
    onLog: vi.fn(async () => undefined),
    onMeta: vi.fn(async () => undefined),
    onSpawn: vi.fn(async () => undefined),
  } as never);
}

describe("hermes resume banner", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it.each([
    ["error", TITLE],
    ["failed", "Backup failed overnight"],
    ["traceback in quotes", 'Why "Traceback" shows in the "failed" column'],
  ])("does not report a session title that contains an error word (%s)", async (_label, title) => {
    const result = await run({ stderr: banner(title) + EXIT_LINE });
    expect(result.exitCode).toBe(0);
    expect(result.errorMessage).toBeUndefined();
  });

  it.each([
    ["one user message", banner(TITLE, 1, 2) + EXIT_LINE],
    ["no title", banner(null) + EXIT_LINE],
    ["CRLF line endings", (banner(TITLE) + EXIT_LINE).replace(/\n/g, "\r\n")],
  ])("recognizes the banner with %s", async (_label, stderr) => {
    expect((await run({ stderr })).errorMessage).toBeUndefined();
  });

  it("reports a real error next to the banner without the title", async () => {
    const result = await run({
      stderr:
        banner(TITLE) +
        "Traceback (most recent call last):\n" +
        "RuntimeError: provider connection reset\n" +
        EXIT_LINE,
    });
    expect(result.errorMessage).toBe(
      "Traceback (most recent call last):\nRuntimeError: provider connection reset",
    );
  });

  it.each([
    ["text after the counts", `${banner(TITLE).trimEnd()} Traceback: boom\n`],
    ["no counts", `↻ Resumed session ${SESSION_ID} "${TITLE}"\n`],
    ["an indented copy", `  ${banner(TITLE)}`],
    ["prose after the session id", `session_id: ${SESSION_ID} failed to save\n`],
  ])("still reports a line that only looks like a status line (%s)", async (_label, line) => {
    expect((await run({ stderr: line + EXIT_LINE })).errorMessage).toBe(line.trimEnd());
  });

  it("reports the exit code of a failed run, not the title", async () => {
    const result = await run({ stderr: banner(TITLE) + EXIT_LINE, exitCode: 1 });
    expect(result.errorMessage).toBe("Hermes exited with code 1");
  });
});
