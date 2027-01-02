import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Command } from "commander";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as prompts from "@clack/prompts";
import { registerConnectCommand } from "../commands/client/connect.js";
import { getStoredBoardCredential } from "../client/board-auth.js";

vi.mock("@clack/prompts", () => ({
  intro: vi.fn(),
  outro: vi.fn(),
  cancel: vi.fn(),
  isCancel: vi.fn(() => false),
  text: vi.fn(),
  select: vi.fn(),
}));

const COMPANY_ID = "22222222-2222-4222-8222-222222222222";
const CHALLENGE_ID = "12345678-1234-4123-8123-123456789abc";
const CHALLENGE_TOKEN = "synthetic-challenge-token";
const BOARD_TOKEN = "pcp_board_handshake_token";
const API_BASE = "https://tenant.example.invalid";

function createProgram(): Command {
  const program = new Command();
  program.exitOverride();
  program.configureOutput({ writeOut: () => {}, writeErr: () => {} });
  registerConnectCommand(program);
  return program;
}

function jsonResponse(body: unknown = { ok: true }, init: ResponseInit = { status: 200 }): Response {
  return new Response(JSON.stringify(body), init);
}

describe("connect command real CLI-auth handshake", () => {
  let originalStdinIsTTY: boolean | undefined;
  let originalStdoutIsTTY: boolean | undefined;
  let originalNoBrowser: string | undefined;
  let originalAuthStore: string | undefined;
  let tempDir: string;
  let contextPath: string;
  let authStorePath: string;

  beforeEach(() => {
    originalStdinIsTTY = process.stdin.isTTY;
    originalStdoutIsTTY = process.stdout.isTTY;
    originalNoBrowser = process.env.PAPERCLIP_NO_BROWSER;
    originalAuthStore = process.env.PAPERCLIP_AUTH_STORE;

    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "paperclip-connect-handshake-"));
    contextPath = path.join(tempDir, "context.json");
    authStorePath = path.join(tempDir, "auth.json");

    process.env.PAPERCLIP_NO_BROWSER = "1";
    process.env.PAPERCLIP_AUTH_STORE = authStorePath;
    Object.defineProperty(process.stdin, "isTTY", { value: true, configurable: true });
    Object.defineProperty(process.stdout, "isTTY", { value: true, configurable: true });

    vi.clearAllMocks();
    vi.restoreAllMocks();
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
  });

  afterEach(() => {
    Object.defineProperty(process.stdin, "isTTY", { value: originalStdinIsTTY, configurable: true });
    Object.defineProperty(process.stdout, "isTTY", { value: originalStdoutIsTTY, configurable: true });
    if (originalNoBrowser === undefined) {
      delete process.env.PAPERCLIP_NO_BROWSER;
    } else {
      process.env.PAPERCLIP_NO_BROWSER = originalNoBrowser;
    }
    if (originalAuthStore === undefined) {
      delete process.env.PAPERCLIP_AUTH_STORE;
    } else {
      process.env.PAPERCLIP_AUTH_STORE = originalAuthStore;
    }
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it("completes the full auth-gated /api/health -> challenge -> poll -> /api/cli-auth/me -> board key flow", async () => {
    vi.mocked(prompts.text).mockResolvedValue(API_BASE);
    vi.mocked(prompts.select).mockResolvedValue(COMPANY_ID);

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      const method = (init?.method ?? "GET").toUpperCase();
      const authHeader = new Headers(init?.headers).get("authorization");

      if (method === "GET" && url.pathname === "/api/health") {
        if (authHeader === `Bearer ${BOARD_TOKEN}`) {
          return jsonResponse({ status: "ok" });
        }
        return jsonResponse(
          { error: "tenant_session_required", message: "Tenant stack session is required" },
          { status: 401 },
        );
      }

      if (method === "POST" && url.pathname === "/api/cli-auth/challenges") {
        return jsonResponse(
          {
            id: CHALLENGE_ID,
            token: CHALLENGE_TOKEN,
            boardApiToken: BOARD_TOKEN,
            approvalPath: `/cli-auth/${CHALLENGE_ID}`,
            approvalUrl: `${API_BASE}/cli-auth/${CHALLENGE_ID}`,
            pollPath: `/cli-auth/challenges/${CHALLENGE_ID}`,
            expiresAt: new Date(Date.now() + 60_000).toISOString(),
            suggestedPollIntervalMs: 500,
          },
          { status: 201 },
        );
      }

      if (
        method === "GET" &&
        url.pathname === `/api/cli-auth/challenges/${CHALLENGE_ID}` &&
        url.searchParams.get("token") === CHALLENGE_TOKEN
      ) {
        return jsonResponse({
          id: CHALLENGE_ID,
          status: "approved",
          command: "paperclipai connect",
          clientName: "paperclipai cli",
          requestedAccess: "board",
          requestedCompanyId: null,
          requestedCompanyName: null,
          approvedAt: "2026-05-24T12:00:00.000Z",
          cancelledAt: null,
          expiresAt: new Date(Date.now() + 60_000).toISOString(),
          approvedByUser: { id: "user-cloud-1", name: "Cloud User", email: "cloud@example.com" },
        });
      }

      if (method === "GET" && url.pathname === "/api/cli-auth/me" && authHeader === `Bearer ${BOARD_TOKEN}`) {
        return jsonResponse({ userId: "user-cloud-1" });
      }

      if (method === "GET" && url.pathname === "/api/companies" && authHeader === `Bearer ${BOARD_TOKEN}`) {
        return jsonResponse([{ id: COMPANY_ID, name: "Cloud Co" }]);
      }

      if (method === "POST" && url.pathname === "/api/board-api-keys" && authHeader === `Bearer ${BOARD_TOKEN}`) {
        return jsonResponse({
          id: "board-key-cloud-1",
          name: "cloud-board-token",
          token: "pcp_board_created",
          createdAt: "2026-05-24T12:00:00.000Z",
          expiresAt: null,
        });
      }

      return jsonResponse({ error: `Unexpected ${method} ${url.pathname}` }, { status: 500 });
    });
    vi.stubGlobal("fetch", fetchMock);

    await createProgram().parseAsync(
      [
        "connect",
        "--persona",
        "board",
        "--profile",
        "cli-cloud-e2e",
        "--token-name",
        "cloud-board-token",
        "--context",
        contextPath,
        "--api-base",
        API_BASE,
        "--json",
      ],
      { from: "user" },
    );

    expect(
      fetchMock.mock.calls.map((call) => [
        (call[1]?.method ?? "GET").toUpperCase(),
        new URL(String(call[0])).pathname,
        new Headers(call[1]?.headers).get("authorization"),
      ]),
    ).toEqual([
      ["GET", "/api/health", null],
      ["POST", "/api/cli-auth/challenges", null],
      ["GET", `/api/cli-auth/challenges/${CHALLENGE_ID}`, null],
      ["GET", "/api/cli-auth/me", `Bearer ${BOARD_TOKEN}`],
      ["GET", "/api/health", `Bearer ${BOARD_TOKEN}`],
      ["GET", "/api/companies", `Bearer ${BOARD_TOKEN}`],
      ["POST", "/api/board-api-keys", `Bearer ${BOARD_TOKEN}`],
    ]);

    expect(getStoredBoardCredential(API_BASE, authStorePath)).toMatchObject({
      apiBase: API_BASE,
      token: BOARD_TOKEN,
      userId: "user-cloud-1",
    });
    expect(JSON.parse(fs.readFileSync(contextPath, "utf8"))).toMatchObject({
      currentProfile: "cli-cloud-e2e",
      profiles: {
        "cli-cloud-e2e": {
          apiBase: API_BASE,
          companyId: COMPANY_ID,
          persona: "board",
          tokenId: "board-key-cloud-1",
          tokenName: "cloud-board-token",
        },
      },
    });
  });

  it("surfaces an actionable error when both /api/health and POST /api/cli-auth/challenges return 401 tenant_session_required", async () => {
    vi.mocked(prompts.text).mockResolvedValue(API_BASE);
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(process, "exit").mockImplementation(((code?: number) => {
      throw new Error(`process.exit(${code})`);
    }) as typeof process.exit);

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      const method = (init?.method ?? "GET").toUpperCase();
      if (
        (method === "GET" && url.pathname === "/api/health") ||
        (method === "POST" && url.pathname === "/api/cli-auth/challenges")
      ) {
        return jsonResponse(
          { error: "tenant_session_required", message: "Tenant stack session is required" },
          { status: 401 },
        );
      }
      return jsonResponse({ error: `Unexpected ${method} ${url.pathname}` }, { status: 500 });
    });
    vi.stubGlobal("fetch", fetchMock);

    await expect(
      createProgram().parseAsync(
        [
          "connect",
          "--persona",
          "board",
          "--profile",
          "cli-gated",
          "--context",
          contextPath,
          "--api-base",
          API_BASE,
        ],
        { from: "user" },
      ),
    ).rejects.toThrow("process.exit(1)");

    expect(
      fetchMock.mock.calls.map((call) => [(call[1]?.method ?? "GET").toUpperCase(), new URL(String(call[0])).pathname]),
    ).toEqual([
      ["GET", "/api/health"],
      ["POST", "/api/cli-auth/challenges"],
    ]);

    const loggedErrors = errorSpy.mock.calls.map((args) => args.map(String).join(" ")).join("\n");
    expect(loggedErrors).toContain(`The server at ${API_BASE} rejected anonymous CLI login (tenant_session_required).`);
    expect(loggedErrors).toContain(`Open ${API_BASE} in your browser to wake it and retry, or pass --api-key directly to CLI commands instead of interactive browser login.`);
  });
});
