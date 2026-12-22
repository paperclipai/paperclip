import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { PaperclipPluginManifestV1 } from "@paperclipai/shared";
import { PLUGIN_RPC_ERROR_CODES } from "@paperclipai/plugin-sdk";

vi.mock("../middleware/logger.js", () => {
  const mockLogger: Record<string, unknown> = {
    trace: vi.fn(),
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    fatal: vi.fn(),
    child: vi.fn(() => mockLogger),
  };
  return { logger: mockLogger, httpLogger: vi.fn() };
});

import { logger } from "../middleware/logger.js";
import { createPluginWorkerManager } from "../services/plugin-worker-manager.js";

const TEST_MANIFEST: PaperclipPluginManifestV1 = {
  id: "test.oauth-broker-redaction",
  apiVersion: 1,
  version: "1.0.0",
  displayName: "OAuth Broker Redaction Test",
  description: "Test worker for sensitive late-reply redaction",
  author: "Paperclip",
  categories: ["connector"],
  capabilities: ["oauth.broker.provide"],
  entrypoints: { worker: "worker.cjs" },
};

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  vi.clearAllMocks();
});

describe("plugin-worker-manager OAuth broker late-reply redaction", () => {
  it("redacts malformed late replies containing state after startMcpOAuthRelaySession times out", async () => {
    const secretState = "relay_state_canary_must_never_leak_9876543210";
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "paperclip-oauth-redact-"));
    tempDirs.push(tempDir);
    const workerPath = path.join(tempDir, "late-relay-worker.cjs");
    fs.writeFileSync(
      workerPath,
      [
        'const readline = require("node:readline");',
        'const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });',
        'rl.on("line", (line) => {',
        '  if (!line.trim()) return;',
        '  const msg = JSON.parse(line);',
        '  if (msg.method === "initialize") {',
        '    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { ok: true, supportedMethods: ["startMcpOAuthRelaySession"] } }) + "\\n");',
        '    return;',
        '  }',
        '  if (msg.method === "startMcpOAuthRelaySession") {',
        '    setTimeout(() => {',
        `      process.stdout.write('{"jsonrpc":"2.0","id":' + JSON.stringify(msg.id) + ',"result":{"state":"${secretState}","callbackUrl":"https://broker.example/cb"\\n');`,
        '    }, 80);',
        '    return;',
        '  }',
        '  if (msg.method === "shutdown") {',
        '    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: {} }) + "\\n");',
        '    setImmediate(() => process.exit(0));',
        '  }',
        '});',
      ].join("\n"),
      "utf8",
    );

    const manager = createPluginWorkerManager();
    try {
      await manager.startWorker("test.oauth-broker-redaction", {
        entrypointPath: workerPath,
        manifest: TEST_MANIFEST,
        config: {},
        instanceInfo: { instanceId: "inst-1", hostVersion: "1.0.0" },
        apiVersion: 1,
        hostHandlers: {},
      });

      vi.mocked(logger.warn).mockClear();
      vi.mocked(logger.error).mockClear();

      await expect(
        manager.call(
          "test.oauth-broker-redaction",
          "startMcpOAuthRelaySession",
          {
            subject: "user-1",
            companyId: "company-1",
            returnUri: "https://tenant.example/api/tools/oauth/callback",
            returnState: "return_state_canary_1234567890",
          },
          25,
        ),
      ).rejects.toMatchObject({ code: PLUGIN_RPC_ERROR_CODES.TIMEOUT });

      await vi.waitFor(() => {
        expect(
          vi.mocked(logger.warn).mock.calls.some(
            (call) =>
              call[1] === "unparsable message from worker"
              && typeof call[0] === "object"
              && call[0] !== null
              && (call[0] as Record<string, unknown>).redacted === true,
          ),
        ).toBe(true);
      });

      const loggedText = [
        ...vi.mocked(logger.warn).mock.calls,
        ...vi.mocked(logger.error).mock.calls,
        ...vi.mocked(logger.info).mock.calls,
        ...vi.mocked(logger.debug).mock.calls,
      ]
        .flat()
        .map((arg) => JSON.stringify(arg))
        .join("\n");

      expect(loggedText).not.toContain(secretState);
      expect(loggedText).not.toContain("return_state_canary_1234567890");
    } finally {
      await manager.stopAll();
    }
  });
});
