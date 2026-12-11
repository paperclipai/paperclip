import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Command } from "commander";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { registerAgentCommands } from "../commands/client/agent.js";
import { registerIssueCommands } from "../commands/client/issue.js";
import { registerRunCommands } from "../commands/client/run.js";

const COMPANY_ID = "22222222-2222-4222-8222-222222222222";
const AGENT_ID = "11111111-1111-4111-8111-111111111111";
const RUN_ID = "33333333-3333-4333-8333-333333333333";
const ISSUE_ID = "44444444-4444-4444-8444-444444444444";

function createProgram(): Command {
  const program = new Command();
  program.exitOverride();
  program.configureOutput({
    writeOut: () => {},
    writeErr: () => {},
  });
  const run = program.command("run").action(() => {});
  registerRunCommands(run);
  registerAgentCommands(program);
  registerIssueCommands(program);
  return program;
}

describe("run inspection commands", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    delete process.env.PAPERCLIP_API_KEY;
    delete process.env.PAPERCLIP_API_URL;
    delete process.env.PAPERCLIP_COMPANY_ID;
    delete process.env.PAPERCLIP_CONTEXT;
  });

  afterEach(() => {
    vi.restoreAllMocks();
    delete process.env.PAPERCLIP_COMPANY_ID;
    delete process.env.PAPERCLIP_CONTEXT;
  });

  it("lists and reads heartbeat runs through run subcommands", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(new Response(JSON.stringify([
        { id: RUN_ID, companyId: COMPANY_ID, agentId: AGENT_ID, status: "running", invocationSource: "on_demand" },
      ]), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({
        id: RUN_ID,
        companyId: COMPANY_ID,
        agentId: AGENT_ID,
        status: "running",
        invocationSource: "on_demand",
      }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({
        text: "hello",
        offset: 0,
        nextOffset: 5,
      }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ id: RUN_ID, status: "cancelled" }), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(process.stdout, "write").mockImplementation(() => true);

    await createProgram().parseAsync([
      "run", "list",
      "--api-base", "http://localhost:3100",
      "--api-key", "board-token",
      "--company-id", COMPANY_ID,
      "--agent-id", AGENT_ID,
      "--limit", "25",
    ], { from: "user" });

    await createProgram().parseAsync([
      "run", "get", RUN_ID,
      "--api-base", "http://localhost:3100",
      "--api-key", "board-token",
    ], { from: "user" });

    await createProgram().parseAsync([
      "run", "log", RUN_ID,
      "--api-base", "http://localhost:3100",
      "--api-key", "board-token",
      "--offset", "4",
      "--limit-bytes", "100",
      "--text",
    ], { from: "user" });

    await createProgram().parseAsync([
      "run", "cancel", RUN_ID,
      "--api-base", "http://localhost:3100",
      "--api-key", "board-token",
    ], { from: "user" });

    expect(fetchMock.mock.calls[0]?.[0]).toBe(
      `http://localhost:3100/api/companies/${COMPANY_ID}/heartbeat-runs?agentId=${AGENT_ID}&limit=25`,
    );
    expect(fetchMock.mock.calls[1]?.[0]).toBe(`http://localhost:3100/api/heartbeat-runs/${RUN_ID}`);
    expect(fetchMock.mock.calls[2]?.[0]).toBe(
      `http://localhost:3100/api/heartbeat-runs/${RUN_ID}/log?offset=4&limitBytes=100`,
    );
    expect(fetchMock.mock.calls[3]?.[0]).toBe(`http://localhost:3100/api/heartbeat-runs/${RUN_ID}/cancel`);
    expect(fetchMock.mock.calls[3]?.[1]?.method).toBe("POST");
  });

  it("supports run events, issues, workspace operations, and watchdog decisions", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(new Response(JSON.stringify([
        { id: 1, runId: RUN_ID, agentId: AGENT_ID, seq: 1, eventType: "output", message: "hi" },
      ]), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify([
        { id: ISSUE_ID, identifier: "PC-1", title: "Fix it", status: "in_progress", priority: "normal" },
      ]), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify([
        { id: "55555555-5555-4555-8555-555555555555", status: "succeeded", phase: "workspace_provision" },
      ]), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ text: "workspace" }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ id: "decision-1", decision: "continue" }), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    vi.spyOn(console, "log").mockImplementation(() => {});

    await createProgram().parseAsync([
      "run", "events", RUN_ID,
      "--api-base", "http://localhost:3100",
      "--api-key", "board-token",
      "--after-seq", "7",
      "--limit", "50",
    ], { from: "user" });
    await createProgram().parseAsync([
      "run", "issues", RUN_ID,
      "--api-base", "http://localhost:3100",
      "--api-key", "board-token",
    ], { from: "user" });
    await createProgram().parseAsync([
      "run", "workspace-operations", RUN_ID,
      "--api-base", "http://localhost:3100",
      "--api-key", "board-token",
    ], { from: "user" });
    await createProgram().parseAsync([
      "run", "workspace-log", "55555555-5555-4555-8555-555555555555",
      "--api-base", "http://localhost:3100",
      "--api-key", "board-token",
    ], { from: "user" });
    await createProgram().parseAsync([
      "run", "watchdog-decision", RUN_ID,
      "--api-base", "http://localhost:3100",
      "--api-key", "board-token",
      "--decision", "continue",
      "--reason", "operator reviewed",
    ], { from: "user" });

    expect(fetchMock.mock.calls[0]?.[0]).toBe(
      `http://localhost:3100/api/heartbeat-runs/${RUN_ID}/events?afterSeq=7&limit=50`,
    );
    expect(fetchMock.mock.calls[1]?.[0]).toBe(`http://localhost:3100/api/heartbeat-runs/${RUN_ID}/issues`);
    expect(fetchMock.mock.calls[2]?.[0]).toBe(`http://localhost:3100/api/heartbeat-runs/${RUN_ID}/workspace-operations`);
    expect(fetchMock.mock.calls[3]?.[0]).toBe(
      "http://localhost:3100/api/workspace-operations/55555555-5555-4555-8555-555555555555/log?offset=0",
    );
    expect(fetchMock.mock.calls[4]?.[0]).toBe(`http://localhost:3100/api/heartbeat-runs/${RUN_ID}/watchdog-decisions`);
    expect(JSON.parse(String(fetchMock.mock.calls[4]?.[1]?.body))).toMatchObject({
      decision: "continue",
      reason: "operator reviewed",
    });
  });

  it("wakes agents and exposes issue run helpers", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({
        id: AGENT_ID,
        name: "Builder",
        companyId: COMPANY_ID,
        urlKey: "builder",
      }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({
        id: RUN_ID,
        companyId: COMPANY_ID,
        agentId: AGENT_ID,
        status: "queued",
      }), { status: 202 }))
      .mockResolvedValueOnce(new Response(JSON.stringify([{ id: RUN_ID, status: "succeeded" }]), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify([{ id: RUN_ID, status: "running" }]), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ id: RUN_ID, status: "running" }), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    vi.spyOn(console, "log").mockImplementation(() => {});

    await createProgram().parseAsync([
      "agent", "wake", "builder",
      "--api-base", "http://localhost:3100",
      "--api-key", "board-token",
      "--company-id", COMPANY_ID,
      "--reason", "manual check",
      "--payload", "{\"issueId\":\"PC-1\"}",
    ], { from: "user" });
    await createProgram().parseAsync([
      "issue", "runs", "PC-1",
      "--api-base", "http://localhost:3100",
      "--api-key", "board-token",
    ], { from: "user" });
    await createProgram().parseAsync([
      "issue", "live-runs", "PC-1",
      "--api-base", "http://localhost:3100",
      "--api-key", "board-token",
    ], { from: "user" });
    await createProgram().parseAsync([
      "issue", "active-run", "PC-1",
      "--api-base", "http://localhost:3100",
      "--api-key", "board-token",
    ], { from: "user" });

    expect(fetchMock.mock.calls[0]?.[0]).toBe(`http://localhost:3100/api/agents/builder?companyId=${COMPANY_ID}`);
    expect(fetchMock.mock.calls[1]?.[0]).toBe(`http://localhost:3100/api/agents/${AGENT_ID}/wakeup`);
    expect(JSON.parse(String(fetchMock.mock.calls[1]?.[1]?.body))).toMatchObject({
      source: "on_demand",
      triggerDetail: "manual",
      reason: "manual check",
      payload: { issueId: "PC-1" },
    });
    expect(fetchMock.mock.calls[2]?.[0]).toBe("http://localhost:3100/api/issues/PC-1/runs");
    expect(fetchMock.mock.calls[3]?.[0]).toBe("http://localhost:3100/api/issues/PC-1/live-runs");
    expect(fetchMock.mock.calls[4]?.[0]).toBe("http://localhost:3100/api/issues/PC-1/active-run");
  });

  it("forwards resolved companyId from env and context profile for agent wake and agent get shortname lookups", async () => {
    const contextDir = fs.mkdtempSync(path.join(os.tmpdir(), "paperclip-agent-shortname-"));
    try {
      const contextPath = path.join(contextDir, "context.json");
      const emptyContextPath = path.join(contextDir, "empty-context.json");
      fs.writeFileSync(
        contextPath,
        JSON.stringify({
          version: 1,
          defaultProfile: "default",
          profiles: {
            default: {
              apiBase: "http://localhost:3100",
              companyId: COMPANY_ID,
            },
          },
        }),
      );
      fs.writeFileSync(
        emptyContextPath,
        JSON.stringify({
          version: 1,
          defaultProfile: "default",
          profiles: {
            default: {
              apiBase: "http://localhost:3100",
            },
          },
        }),
      );

      const fetchMock = vi
        .fn()
        .mockResolvedValueOnce(new Response(JSON.stringify({
          id: AGENT_ID,
          name: "Builder",
          companyId: COMPANY_ID,
          urlKey: "builder",
        }), { status: 200 }))
        .mockResolvedValueOnce(new Response(JSON.stringify({
          id: RUN_ID,
          companyId: COMPANY_ID,
          agentId: AGENT_ID,
          status: "queued",
        }), { status: 202 }))
        .mockResolvedValueOnce(new Response(JSON.stringify({
          id: AGENT_ID,
          name: "Builder",
          companyId: COMPANY_ID,
          urlKey: "builder",
        }), { status: 200 }))
        .mockResolvedValueOnce(new Response(JSON.stringify({
          id: RUN_ID,
          companyId: COMPANY_ID,
          agentId: AGENT_ID,
          status: "queued",
        }), { status: 202 }))
        .mockResolvedValueOnce(new Response(JSON.stringify({
          id: AGENT_ID,
          name: "Builder",
          companyId: COMPANY_ID,
          urlKey: "builder",
        }), { status: 200 }))
        .mockResolvedValueOnce(new Response(JSON.stringify({
          id: AGENT_ID,
          name: "Builder",
          companyId: COMPANY_ID,
          urlKey: "builder",
        }), { status: 200 }))
        .mockResolvedValueOnce(new Response(JSON.stringify({
          id: AGENT_ID,
          name: "Builder",
          companyId: COMPANY_ID,
          urlKey: "builder",
        }), { status: 200 }));
      vi.stubGlobal("fetch", fetchMock);
      vi.spyOn(console, "log").mockImplementation(() => {});

      process.env.PAPERCLIP_COMPANY_ID = COMPANY_ID;
      await createProgram().parseAsync([
        "agent", "wake", "builder",
        "--context", emptyContextPath,
        "--api-base", "http://localhost:3100",
        "--api-key", "board-token",
      ], { from: "user" });

      delete process.env.PAPERCLIP_COMPANY_ID;
      await createProgram().parseAsync([
        "agent", "wake", "builder",
        "--context", contextPath,
        "--api-key", "board-token",
      ], { from: "user" });

      await createProgram().parseAsync([
        "agent", "get", "builder",
        "--context", contextPath,
        "--api-key", "board-token",
      ], { from: "user" });

      await createProgram().parseAsync([
        "agent", "get", "builder",
        "--context", emptyContextPath,
        "--api-base", "http://localhost:3100",
        "--api-key", "board-token",
        "--company-id", COMPANY_ID,
      ], { from: "user" });

      await createProgram().parseAsync([
        "agent", "get", AGENT_ID,
        "--context", emptyContextPath,
        "--api-base", "http://localhost:3100",
        "--api-key", "board-token",
      ], { from: "user" });

      expect(fetchMock.mock.calls[0]?.[0]).toBe(`http://localhost:3100/api/agents/builder?companyId=${COMPANY_ID}`);
      expect(fetchMock.mock.calls[1]?.[0]).toBe(`http://localhost:3100/api/agents/${AGENT_ID}/wakeup`);
      expect(fetchMock.mock.calls[2]?.[0]).toBe(`http://localhost:3100/api/agents/builder?companyId=${COMPANY_ID}`);
      expect(fetchMock.mock.calls[3]?.[0]).toBe(`http://localhost:3100/api/agents/${AGENT_ID}/wakeup`);
      expect(fetchMock.mock.calls[4]?.[0]).toBe(`http://localhost:3100/api/agents/builder?companyId=${COMPANY_ID}`);
      expect(fetchMock.mock.calls[5]?.[0]).toBe(`http://localhost:3100/api/agents/builder?companyId=${COMPANY_ID}`);
      expect(fetchMock.mock.calls[6]?.[0]).toBe(`http://localhost:3100/api/agents/${AGENT_ID}`);
    } finally {
      fs.rmSync(contextDir, { recursive: true, force: true });
    }
  });

  it("warns on stderr when run list returns a full server-capped page", async () => {
    const page = Array.from({ length: 200 }, (_, i) => ({
      id: `33333333-3333-4333-8333-${String(i).padStart(12, "0")}`,
      companyId: COMPANY_ID,
      agentId: AGENT_ID,
      status: "succeeded",
      invocationSource: "on_demand",
    }));
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify(page), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    vi.spyOn(console, "log").mockImplementation(() => {});
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    await createProgram().parseAsync([
      "run", "list",
      "--api-base", "http://localhost:3100",
      "--api-key", "board-token",
      "--company-id", COMPANY_ID,
    ], { from: "user" });

    // No limit is sent by default, and the full 200-row page is flagged.
    expect(fetchMock.mock.calls[0]?.[0]).toBe(
      `http://localhost:3100/api/companies/${COMPANY_ID}/heartbeat-runs`,
    );
    expect(errSpy).toHaveBeenCalledTimes(1);
    expect(errSpy.mock.calls[0]?.[0]).toContain("newest 200 runs");
    expect(errSpy.mock.calls[0]?.[0]).toContain("1000 max");
  });

  it("warns when a negative limit makes the server return a single run", async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify([
      { id: RUN_ID, companyId: COMPANY_ID, agentId: AGENT_ID, status: "succeeded", invocationSource: "on_demand" },
    ]), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    vi.spyOn(console, "log").mockImplementation(() => {});
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    await createProgram().parseAsync([
      "run", "list",
      "--api-base", "http://localhost:3100",
      "--api-key", "board-token",
      "--company-id", COMPANY_ID,
      "--limit=-1",
    ], { from: "user" });

    expect(errSpy).toHaveBeenCalledTimes(1);
    expect(errSpy.mock.calls[0]?.[0]).toContain("newest 1 runs");
  });

  it("does not advise raising --limit when the page already hit the server ceiling", async () => {
    const page = Array.from({ length: 1000 }, (_, i) => ({
      id: `33333333-3333-4333-8333-${String(i).padStart(12, "0")}`,
      companyId: COMPANY_ID,
      agentId: AGENT_ID,
      status: "succeeded",
      invocationSource: "on_demand",
    }));
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify(page), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    vi.spyOn(console, "log").mockImplementation(() => {});
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    await createProgram().parseAsync([
      "run", "list",
      "--api-base", "http://localhost:3100",
      "--api-key", "board-token",
      "--company-id", COMPANY_ID,
      "--limit", "5000",
    ], { from: "user" });

    expect(errSpy).toHaveBeenCalledTimes(1);
    expect(errSpy.mock.calls[0]?.[0]).toContain("newest 1000 runs");
    expect(errSpy.mock.calls[0]?.[0]).not.toContain("Raise --limit");
  });

  it("stays quiet when run list returns a partial page", async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify([
      { id: RUN_ID, companyId: COMPANY_ID, agentId: AGENT_ID, status: "running", invocationSource: "on_demand" },
    ]), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    vi.spyOn(console, "log").mockImplementation(() => {});
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    await createProgram().parseAsync([
      "run", "list",
      "--api-base", "http://localhost:3100",
      "--api-key", "board-token",
      "--company-id", COMPANY_ID,
      "--limit", "25",
    ], { from: "user" });

    expect(errSpy).not.toHaveBeenCalled();
  });
});
