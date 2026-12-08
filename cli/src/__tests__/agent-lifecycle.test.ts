import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Command } from "commander";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { registerAgentCommands } from "../commands/client/agent.js";

const COMPANY_ID = "22222222-2222-4222-8222-222222222222";
const AGENT_ID = "11111111-1111-4111-8111-111111111111";
const REVISION_ID = "33333333-3333-4333-8333-333333333333";

function createProgram(): Command {
  const program = new Command();
  program.exitOverride();
  program.configureOutput({
    writeOut: () => {},
    writeErr: () => {},
  });
  registerAgentCommands(program);
  return program;
}

async function run(args: string[]): Promise<void> {
  await createProgram().parseAsync([
    ...args,
    "--api-base", "http://localhost:3100",
    "--api-key", "board-token",
  ], { from: "user" });
}

describe("agent lifecycle commands", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    delete process.env.PAPERCLIP_API_KEY;
    delete process.env.PAPERCLIP_API_URL;
    vi.spyOn(console, "log").mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("wraps agent lifecycle and state endpoints", async () => {
    const fetchMock = vi.fn().mockImplementation(() => Promise.resolve(jsonResponse()));
    vi.stubGlobal("fetch", fetchMock);

    await run([
      "agent", "create",
      "--company-id", COMPANY_ID,
      "--payload-json", JSON.stringify({ name: "Builder", adapterType: "codex_local" }),
    ]);
    await run(["agent", "hire", "--company-id", COMPANY_ID, "--payload-json", "{}"]);
    await run(["agent", "update", AGENT_ID, "--payload-json", JSON.stringify({ title: "Senior Builder" })]);
    await run(["agent", "pause", AGENT_ID]);
    await run(["agent", "resume", AGENT_ID]);
    await run(["agent", "clear-error", AGENT_ID]);
    await run(["agent", "approve", AGENT_ID]);
    await run(["agent", "terminate", AGENT_ID]);
    await run(["agent", "heartbeat:invoke", AGENT_ID]);
    await run(["agent", "claude-login", AGENT_ID]);
    await run(["agent", "delete", AGENT_ID, "--yes"]);

    expect(fetchMock.mock.calls.map((call) => [call[1]?.method ?? "GET", call[0]])).toEqual([
      ["POST", `http://localhost:3100/api/companies/${COMPANY_ID}/agents`],
      ["POST", `http://localhost:3100/api/companies/${COMPANY_ID}/agent-hires`],
      ["PATCH", `http://localhost:3100/api/agents/${AGENT_ID}`],
      ["POST", `http://localhost:3100/api/agents/${AGENT_ID}/pause`],
      ["POST", `http://localhost:3100/api/agents/${AGENT_ID}/resume`],
      ["POST", `http://localhost:3100/api/agents/${AGENT_ID}/clear-error`],
      ["POST", `http://localhost:3100/api/agents/${AGENT_ID}/approve`],
      ["POST", `http://localhost:3100/api/agents/${AGENT_ID}/terminate`],
      ["POST", `http://localhost:3100/api/agents/${AGENT_ID}/heartbeat/invoke`],
      ["POST", `http://localhost:3100/api/agents/${AGENT_ID}/claude-login`],
      ["DELETE", `http://localhost:3100/api/agents/${AGENT_ID}`],
    ]);
  });

  it("prints the server result when clearing an error with JSON output", async () => {
    const cleared = { id: AGENT_ID, status: "idle", errorReason: null };
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse(cleared));
    vi.stubGlobal("fetch", fetchMock);

    await run(["agent", "clear-error", AGENT_ID, "--json"]);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0]?.[1]).toMatchObject({ method: "POST", body: "{}" });
    expect(console.log).toHaveBeenCalledWith(JSON.stringify(cleared, null, 2));
  });

  it.each([
    { status: 403, message: "Insufficient permission to clear this agent's error" },
    { status: 409, message: "Agent is not in error status" },
  ])("reports a $status clear-error refusal without attempting another lifecycle action", async ({ status, message }) => {
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse({ error: message }, { status }));
    vi.stubGlobal("fetch", fetchMock);
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(process, "exit").mockImplementation(((code?: string | number | null) => {
      throw new Error(`exit:${code ?? 0}`);
    }) as typeof process.exit);

    await expect(run(["agent", "clear-error", AGENT_ID])).rejects.toThrow("exit:1");
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("sends automatic selection when omitted and supports explicit runner overrides", async () => {
    const fetchMock = vi.fn().mockImplementation(() => Promise.resolve(jsonResponse()));
    vi.stubGlobal("fetch", fetchMock);
    const payload = { name: "Builder", adapterType: "codex_local" };
    await run(["agent", "create", "--company-id", COMPANY_ID, "--payload-json", JSON.stringify(payload)]);
    await run(["agent", "create", "--company-id", COMPANY_ID, "--payload-json", JSON.stringify({ ...payload, runner: "auto" }), "--runner", "legacy"]);
    await run(["agent", "hire", "--company-id", COMPANY_ID, "--payload-json", JSON.stringify(payload), "--runner", "paperclip"]);
    expect(JSON.parse(fetchMock.mock.calls[0]![1].body).runner).toBeUndefined();
    expect(JSON.parse(fetchMock.mock.calls[1]![1].body).runner).toBe("legacy");
    expect(JSON.parse(fetchMock.mock.calls[2]![1].body).runner).toBe("paperclip");
  });

  it("wraps configuration, runtime, skills, and instructions endpoints", async () => {
    const fetchMock = vi.fn().mockImplementation(() => Promise.resolve(jsonResponse()));
    vi.stubGlobal("fetch", fetchMock);

    await run(["agent", "permissions:update", AGENT_ID, "--payload-json", JSON.stringify({ canCreateAgents: true, canAssignTasks: true })]);
    await run(["agent", "configuration", AGENT_ID]);
    await run(["agent", "config-revisions", AGENT_ID]);
    await run(["agent", "config-revision:get", AGENT_ID, REVISION_ID]);
    await run(["agent", "config-revision:rollback", AGENT_ID, REVISION_ID]);
    await run(["agent", "runtime-state", AGENT_ID]);
    await run(["agent", "runtime-state:reset-session", AGENT_ID, "--task-key", "task-1"]);
    await run(["agent", "task-sessions", AGENT_ID]);
    await run(["agent", "skills", AGENT_ID]);
    await run([
      "agent",
      "skills:sync",
      AGENT_ID,
      "--desired-skills",
      "paperclip,github",
      "--mode",
      "replace",
    ]);
    await run(["agent", "instructions-path:update", AGENT_ID, "--payload-json", JSON.stringify({ path: "/tmp/AGENTS.md" })]);
    await run(["agent", "instructions-bundle", AGENT_ID]);
    await run(["agent", "instructions-bundle:update", AGENT_ID, "--payload-json", JSON.stringify({ mode: "managed" })]);
    await run(["agent", "instructions-file:get", AGENT_ID, "--path", "AGENTS.md"]);
    await run(["agent", "instructions-file:put", AGENT_ID, "--path", "AGENTS.md", "--content", "hello", "--base-revision-id", REVISION_ID]);
    await run(["agent", "instructions-file:put", AGENT_ID, "--path", "notes.md", "--content", "hi", "--base-hash", "null"]);
    await expect(run(["agent", "instructions-file:put", AGENT_ID, "--path", "AGENTS.md", "--content", "hi", "--base-revision-id", "null", "--base-hash", "null"])).rejects.toThrow("cannot be used with");
    await run(["agent", "instructions-file:delete", AGENT_ID, "--path", "AGENTS.md", "--yes"]);

    expect(fetchMock.mock.calls.map((call) => [call[1]?.method ?? "GET", call[0]])).toEqual([
      ["PATCH", `http://localhost:3100/api/agents/${AGENT_ID}/permissions`],
      ["GET", `http://localhost:3100/api/agents/${AGENT_ID}/configuration`],
      ["GET", `http://localhost:3100/api/agents/${AGENT_ID}/config-revisions`],
      ["GET", `http://localhost:3100/api/agents/${AGENT_ID}/config-revisions/${REVISION_ID}`],
      ["POST", `http://localhost:3100/api/agents/${AGENT_ID}/config-revisions/${REVISION_ID}/rollback`],
      ["GET", `http://localhost:3100/api/agents/${AGENT_ID}/runtime-state`],
      ["POST", `http://localhost:3100/api/agents/${AGENT_ID}/runtime-state/reset-session`],
      ["GET", `http://localhost:3100/api/agents/${AGENT_ID}/task-sessions`],
      ["GET", `http://localhost:3100/api/agents/${AGENT_ID}/skills`],
      ["POST", `http://localhost:3100/api/agents/${AGENT_ID}/skills/sync`],
      ["PATCH", `http://localhost:3100/api/agents/${AGENT_ID}/instructions-path`],
      ["GET", `http://localhost:3100/api/agents/${AGENT_ID}/instructions-bundle`],
      ["PATCH", `http://localhost:3100/api/agents/${AGENT_ID}/instructions-bundle`],
      ["GET", `http://localhost:3100/api/agents/${AGENT_ID}/instructions-bundle/file?path=AGENTS.md`],
      ["PUT", `http://localhost:3100/api/agents/${AGENT_ID}/instructions-bundle/file`],
      ["PUT", `http://localhost:3100/api/agents/${AGENT_ID}/instructions-bundle/file`],
      ["DELETE", `http://localhost:3100/api/agents/${AGENT_ID}/instructions-bundle/file?path=AGENTS.md`],
    ]);
    const putBodies = fetchMock.mock.calls.filter((call) => call[1]?.method === "PUT").map((call) => JSON.parse(call[1].body));
    expect(putBodies).toEqual([
      { path: "AGENTS.md", content: "hello", baseRevisionId: REVISION_ID, clearLegacyPromptTemplate: false },
      { path: "notes.md", content: "hi", baseHash: null, clearLegacyPromptTemplate: false },
    ]);
  });

  it("grants and revokes one permission without replacing the grant list", async () => {
    const fetchMock = vi.fn().mockImplementation(() => Promise.resolve(jsonResponse()));
    vi.stubGlobal("fetch", fetchMock);
    await run(["agent", "permission:grant", AGENT_ID, "commentary:view"]);
    await run(["agent", "permission:revoke", AGENT_ID, "commentary:view"]);
    expect(fetchMock.mock.calls.map(call => [call[0], call[1]?.method, JSON.parse(call[1]?.body)])).toEqual([
      [`http://localhost:3100/api/agents/${AGENT_ID}/permission-grants`, "PATCH", { permissionKey: "commentary:view", enabled: true }],
      [`http://localhost:3100/api/agents/${AGENT_ID}/permission-grants`, "PATCH", { permissionKey: "commentary:view", enabled: false }],
    ]);
  });

  it("refuses to delete an instructions file without confirmation", async () => {
    const fetchMock = vi.fn().mockImplementation(() => Promise.resolve(jsonResponse()));
    vi.stubGlobal("fetch", fetchMock);
    vi.spyOn(process, "exit").mockImplementation(((code?: string | number | null) => {
      throw new Error(`exit:${code ?? 0}`);
    }) as typeof process.exit);

    await expect(run(["agent", "instructions-file:delete", AGENT_ID, "--path", "AGENTS.md"])).rejects.toThrow(
      "exit:1",
    );

    expect(fetchMock).not.toHaveBeenCalled();
  });

  describe("local-cli skills install", () => {
    const HOME_OVERRIDES = ["CODEX_HOME", "CLAUDE_HOME", "KIMI_CODE_HOME", "COPILOT_HOME"] as const;
    const DEFAULT_HOME_DIRS = [".codex", ".claude", ".kimi-code", ".copilot"] as const;
    let sandbox = "";

    beforeEach(async () => {
      sandbox = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-local-cli-"));
      const checkout = path.join(sandbox, "checkout");
      await fs.mkdir(path.join(checkout, "skills", "paperclip"), { recursive: true });
      vi.spyOn(process, "cwd").mockReturnValue(checkout);
      vi.stubGlobal(
        "fetch",
        vi.fn().mockImplementation((_url: string, init?: RequestInit) =>
          Promise.resolve(
            jsonResponse(
              init?.method === "POST"
                ? { id: "key-1", name: "local-cli", token: "agent-key-token", createdAt: "2026-01-01T00:00:00.000Z" }
                : { id: AGENT_ID, companyId: COMPANY_ID },
            ),
          ),
        ),
      );
    });

    afterEach(async () => {
      vi.unstubAllEnvs();
      await fs.rm(sandbox, { recursive: true, force: true });
    });

    async function installedSkills(skillsDir: string): Promise<string[]> {
      return fs.readdir(skillsDir).catch(() => []);
    }

    it("installs into the home each local CLI points at", async () => {
      const homes = HOME_OVERRIDES.map((name) => ({ name, dir: path.join(sandbox, name) }));
      for (const { name, dir } of homes) vi.stubEnv(name, dir);

      await run(["agent", "local-cli", AGENT_ID, "--company-id", COMPANY_ID]);

      for (const { dir } of homes) {
        expect(await installedSkills(path.join(dir, "skills"))).toContain("paperclip");
      }
    });

    it("falls back to the default home directory of each local CLI", async () => {
      for (const name of HOME_OVERRIDES) vi.stubEnv(name, "");
      vi.stubEnv("HOME", sandbox);
      vi.stubEnv("USERPROFILE", sandbox);

      await run(["agent", "local-cli", AGENT_ID, "--company-id", COMPANY_ID]);

      for (const dir of DEFAULT_HOME_DIRS) {
        expect(await installedSkills(path.join(sandbox, dir, "skills"))).toContain("paperclip");
      }
    });
  });
});

function jsonResponse(body: unknown = { ok: true }, init: ResponseInit = { status: 200 }): Response {
  return new Response(JSON.stringify(body), init);
}
