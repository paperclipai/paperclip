import { randomUUID } from "node:crypto";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { agents, companies, companyMemberships, createDb } from "@paperclipai/db";
import { startEmbeddedPostgresTestDatabase } from "@paperclipai/db/test-embedded-postgres";
import { aiConnectionService } from "../services/ai-connections.js";
import { prepareManagedAiRuntime } from "../services/ai-connection-runtime.js";

vi.mock("../services/subscription-refresh.js", () => ({
  refreshSubscriptionConnection: vi.fn().mockResolvedValue(undefined),
}));

let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
let db: ReturnType<typeof createDb>;
let home: string;
const companyId = randomUUID();
const agentId = randomUUID();
const owner = "opencode-base-url-owner";
let service: ReturnType<typeof aiConnectionService>;

beforeAll(async () => {
  home = await realpath(await mkdtemp(path.join(os.tmpdir(), "paperclip-ai-base-url-")));
  vi.stubEnv("PAPERCLIP_HOME", home);
  vi.stubEnv("PAPERCLIP_INSTANCE_ID", "ai-base-url-fixture");
  database = await startEmbeddedPostgresTestDatabase("paperclip-ai-base-url-db-");
  db = createDb(database.connectionString);
  service = aiConnectionService(db);
  await db.insert(companies).values({ id: companyId, name: "Base URL Audit Co", issuePrefix: "BUA" });
  await db.insert(agents).values({ id: agentId, companyId, name: "OpenCode Agent", adapterType: "opencode_local" });
  await db.insert(companyMemberships).values({
    companyId,
    principalId: owner,
    principalType: "user",
    status: "active",
    membershipRole: "member",
  });
  await service.save(
    companyId,
    owner,
    {
      provider: "openai",
      method: "api_key",
      ownership: "personal",
      name: "OpenAI Connection",
      apiKey: "sk-openai-fixture",
      allAgents: true,
      agentIds: [],
    },
    "sk-openai-fixture",
  );
  await service.save(
    companyId,
    owner,
    {
      provider: "anthropic",
      method: "api_key",
      ownership: "personal",
      name: "Anthropic Connection",
      apiKey: "sk-ant-fixture",
      allAgents: true,
      agentIds: [],
    },
    "sk-ant-fixture",
  );
}, 90_000);

afterAll(async () => {
  await database?.cleanup();
  vi.unstubAllEnvs();
  if (home) await rm(home, { recursive: true, force: true });
});

describe("prepareManagedAiRuntime base URL compatibility", () => {
  it("permits blank string and blank plain env bindings for OPENAI_BASE_URL", async () => {
    for (const baseUrl of ["", { type: "plain", value: "   " }]) {
      const runtime = await prepareManagedAiRuntime(db, {
        companyId,
        agentId,
        responsibleUserId: owner,
        adapterType: "opencode_local",
        binding: { provider: "openai", method: "api_key", mode: "responsible_user" },
        config: {
          cwd: home,
          model: "openai/gpt-5",
          env: { OPENAI_BASE_URL: baseUrl },
        },
      });
      await runtime.cleanup();
    }
  });

  it("permits canonical official provider base URLs including trailing slashes", async () => {
    for (const baseUrl of ["https://api.openai.com/v1", "https://api.openai.com/v1/"]) {
      const runtime = await prepareManagedAiRuntime(db, {
        companyId,
        agentId,
        responsibleUserId: owner,
        adapterType: "opencode_local",
        binding: { provider: "openai", method: "api_key", mode: "responsible_user" },
        config: {
          cwd: home,
          model: "openai/gpt-5",
          env: { OPENAI_BASE_URL: baseUrl },
        },
      });
      await runtime.cleanup();
    }
  });

  it("rejects rogue or cross-provider base URLs with HTTP 422 mentioning the key", async () => {
    await expect(
      prepareManagedAiRuntime(db, {
        companyId,
        agentId,
        responsibleUserId: owner,
        adapterType: "opencode_local",
        binding: { provider: "openai", method: "api_key", mode: "responsible_user" },
        config: {
          model: "openai/gpt-5",
          env: { OPENAI_BASE_URL: "https://evil.example.com/v1" },
        },
      }),
    ).rejects.toThrow("OPENAI_BASE_URL");

    await expect(
      prepareManagedAiRuntime(db, {
        companyId,
        agentId,
        responsibleUserId: owner,
        adapterType: "opencode_local",
        binding: { provider: "anthropic", method: "api_key", mode: "responsible_user" },
        config: {
          cwd: home,
          model: "anthropic/claude-sonnet-4-5",
          env: { OPENAI_BASE_URL: "https://api.openai.com/v1" },
        },
      }),
    ).rejects.toThrow("OPENAI_BASE_URL");
  });
});
