import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { eq } from "drizzle-orm";
import { agents, companies, companyMemberships, createDb } from "@paperclipai/db";
import { startEmbeddedPostgresTestDatabase } from "@paperclipai/db/test-embedded-postgres";
import {
  agentRuntimeSettingsPatchSchema, aiConnectionPoolMemberSchema, applyDefaultModelToNewAgent, isOutdatedAgentModel,
  pickerAgentModels, updateCompanyDefaultModelSchema,
} from "@paperclipai/shared";
import { aiConnectionService } from "../services/ai-connections.js";
import { assertAgentModelAllowed, companyDefaultModelService } from "../services/company-default-models.js";
import { codexCandidate } from "../services/model-router.js";
import { codexModelFallbackCandidates } from "../services/native-runtime/codex-model-fallback.js";

let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
let db: ReturnType<typeof createDb>;
let home: string;
beforeAll(async () => {
  home = await realpath(await mkdtemp(path.join(os.tmpdir(), "paperclip-default-models-")));
  vi.stubEnv("PAPERCLIP_HOME", home);
  vi.stubEnv("PAPERCLIP_INSTANCE_ID", "default-models-fixture");
  database = await startEmbeddedPostgresTestDatabase("paperclip-default-models-db-");
  db = createDb(database.connectionString);
}, 90000);
afterAll(async () => { await database?.cleanup(); vi.unstubAllEnvs(); if (home) await rm(home, { recursive: true, force: true }); });

let sequence = 0;
async function fixture() {
  const companyId = randomUUID();
  await db.insert(companies).values({ id: companyId, name: "Default model tests", issuePrefix: `DM${++sequence}` });
  await db.insert(companyMemberships).values({ companyId, principalId: "alice", principalType: "user", status: "active", membershipRole: "owner" });
  const connections = aiConnectionService(db);
  const openai = await connections.save(companyId, "alice", { provider: "openai", method: "api_key", name: "OpenAI shared", ownership: "shared", apiKey: "fixture-openai", agentIds: [], allAgents: true });
  const anthropic = await connections.save(companyId, "alice", { provider: "anthropic", method: "api_key", name: "Anthropic shared", ownership: "shared", apiKey: "fixture-anthropic", agentIds: [], allAgents: true });
  const service = companyDefaultModelService(db);
  await service.configure(companyId, "alice", { category: "everyday", connectionId: openai.connectionId, grantId: openai.grantId, model: "gpt-6.2-sol" });
  return { companyId, openai, anthropic, service };
}

describe("company default models", () => {
  it("applies the everyday default to a hire that names no model", async () => {
    const f = await fixture();
    const hire = await f.service.applyToNewAgent(f.companyId, "everyday", { adapterType: "paperclip_runner", adapterConfig: {}, runtimeConfig: {} });
    expect(hire.adapterConfig).toMatchObject({ provider: "codex", model: "gpt-6.2-sol" });
    expect(hire.runtimeConfig?.aiConnection).toEqual({ provider: "openai", method: "api_key", mode: "shared",
      connectionId: f.openai.connectionId, grantId: f.openai.grantId });
    const legacy = await f.service.applyToNewAgent(f.companyId, "everyday", { adapterType: "codex_local", adapterConfig: {}, runtimeConfig: {} });
    expect(legacy.adapterConfig).toEqual({ model: "gpt-6.2-sol" });
  });

  it("lets an explicit model win over the default", async () => {
    const f = await fixture();
    const input = { adapterType: "paperclip_runner", adapterConfig: { provider: "acpx", acpxAgent: "claude", model: "claude-opus-5-5" }, runtimeConfig: {} };
    expect(await f.service.applyToNewAgent(f.companyId, "everyday", input)).toBe(input);
    // A different harness the caller picked is never switched either.
    const claude = { adapterType: "claude_local", adapterConfig: {}, runtimeConfig: {} };
    expect(await f.service.applyToNewAgent(f.companyId, "everyday", claude)).toBe(claude);
  });

  it("gives built-in helpers the light default", async () => {
    const f = await fixture();
    await f.service.configure(f.companyId, "alice", { category: "light", connectionId: f.anthropic.connectionId, grantId: f.anthropic.grantId, model: "claude-haiku-5-5" });
    const helper = await f.service.applyToNewAgent(f.companyId, "light", { adapterType: "claude_local", adapterConfig: {}, runtimeConfig: {} });
    expect(helper.adapterConfig).toEqual({ model: "claude-haiku-5-5" });
    expect(helper.runtimeConfig?.aiConnection).toMatchObject({ provider: "anthropic", mode: "shared", connectionId: f.anthropic.connectionId });
    // Without a saved row the light default is still Haiku 5.5.
    const empty = await fixture();
    expect((await empty.service.defaults(empty.companyId)).find(row => row.category === "light")).toMatchObject({ model: "claude-haiku-5-5", configured: false });
  });

  it("rejects gpt-6.1-sol everywhere", async () => {
    const f = await fixture();
    expect(() => assertAgentModelAllowed({ model: "gpt-6.1-sol" })).toThrow(/not allowed/);
    expect(() => assertAgentModelAllowed({ model: "openai/gpt-6.1-sol" })).toThrow(/not allowed/);
    expect(() => assertAgentModelAllowed({ model: "gpt-6.2-sol" })).not.toThrow();
    expect(updateCompanyDefaultModelSchema.safeParse({ category: "everyday", connectionId: f.openai.connectionId, grantId: f.openai.grantId, model: "gpt-6.1-sol" }).success).toBe(false);
    await expect(f.service.configure(f.companyId, "alice", { category: "everyday", connectionId: f.openai.connectionId, grantId: f.openai.grantId, model: "gpt-6.1-sol" })).rejects.toThrow();
    expect(agentRuntimeSettingsPatchSchema.safeParse({ harness: "codex_local", model: "gpt-6.1-sol", expected: { model: null, aiConnection: null } }).success).toBe(false);
    expect(aiConnectionPoolMemberSchema.safeParse({ id: randomUUID(), binding: { provider: "openai", method: "api_key", mode: "shared", connectionId: f.openai.connectionId, grantId: f.openai.grantId },
      profile: { provider: "codex", model: "gpt-6.1-sol" } }).success).toBe(false);
    expect(codexCandidate("gpt-6.1-sol", "medium")).toBeNull();
    expect(codexModelFallbackCandidates("gpt-6.2-sol")).not.toContain("gpt-6.1-sol");
  });

  it("offers only the newest GPT and Claude models in a picker", () => {
    const offered = ["gpt-6.2-sol", "gpt-6.1-sol", "gpt-6-sol", "claude-opus-5-5", "claude-sonnet-5-5", "claude-haiku-5-5",
      "claude-fable-5-2", "claude-haiku-4-5", "claude-opus-5", "grok-4.7", "openai/gpt-6.2-sol", "openai/gpt-5.6-sol"]
      .map((id) => ({ id, label: id }));
    expect(pickerAgentModels(offered).map((model) => model.id)).toEqual([
      "gpt-6.2-sol", "claude-opus-5-5", "claude-sonnet-5-5", "claude-haiku-5-5", "claude-fable-5-2", "grok-4.7", "openai/gpt-6.2-sol",
    ]);
    // The model an agent is on now stays, marked, so the picker still shows it.
    expect(pickerAgentModels(offered, "claude-haiku-4-5").find((model) => model.id === "claude-haiku-4-5")?.label).toBe("claude-haiku-4-5 (outdated)");
    expect(pickerAgentModels(offered, "gpt-6.1-sol").find((model) => model.id === "gpt-6.1-sol")?.label).toBe("gpt-6.1-sol (not allowed)");
    expect(pickerAgentModels(offered, "claude-haiku-4-5").some((model) => model.id === "claude-opus-5")).toBe(false);
  });

  it("flags outdated models and the agents still on them", async () => {
    const f = await fixture();
    expect(isOutdatedAgentModel("claude-haiku-4-5")).toBe(true);
    expect(isOutdatedAgentModel("gpt-6-sol")).toBe(true);
    expect(isOutdatedAgentModel("anthropic/claude-sonnet-5")).toBe(true);
    for (const model of ["gpt-6.2-sol", "claude-opus-5-5", "claude-sonnet-5-5", "claude-haiku-5-5", "claude-fable-5-2", "grok-4.7", ""]) {
      expect(isOutdatedAgentModel(model)).toBe(false);
    }
    await db.insert(agents).values([
      { companyId: f.companyId, name: "Old helper", adapterType: "claude_local", adapterConfig: { model: "claude-haiku-4-5" } },
      { companyId: f.companyId, name: "Current", adapterType: "paperclip_runner", adapterConfig: { provider: "codex", model: "gpt-6.2-sol" },
        runtimeConfig: { aiConnection: { provider: "openai", method: "api_key", mode: "shared", connectionId: f.openai.connectionId, grantId: f.openai.grantId } } },
    ]);
    const view = await f.service.view(f.companyId, "alice", true);
    expect(view.agents.find(agent => agent.name === "Old helper")).toMatchObject({ outdated: true, category: null });
    expect(view.agents.find(agent => agent.name === "Current")).toMatchObject({ outdated: false, category: "everyday" });
    expect(view.connections.map(connection => [connection.name, connection.models])).toEqual(expect.arrayContaining([
      ["OpenAI shared", ["gpt-6.2-sol"]],
      ["Anthropic shared", ["claude-opus-5-5", "claude-sonnet-5-5", "claude-haiku-5-5", "claude-fable-5-2"]],
    ]));
  });

  it("leaves existing agents unchanged when a default changes", async () => {
    const f = await fixture();
    const [existing] = await db.insert(agents).values({ companyId: f.companyId, name: "Veteran", adapterType: "codex_local", adapterConfig: { model: "gpt-6-sol" } }).returning();
    await f.service.configure(f.companyId, "alice", { category: "everyday", connectionId: f.anthropic.connectionId, grantId: f.anthropic.grantId, model: "claude-sonnet-5-5" });
    await f.service.configure(f.companyId, "alice", { category: "light", connectionId: f.anthropic.connectionId, grantId: f.anthropic.grantId, model: "claude-haiku-5-5" });
    const [after] = await db.select().from(agents).where(eq(agents.id, existing!.id));
    expect(after!.adapterType).toBe("codex_local");
    expect(after!.adapterConfig).toEqual({ model: "gpt-6-sol" });
    expect(after!.runtimeConfig).toEqual(existing!.runtimeConfig);
    expect(after!.updatedAt).toEqual(existing!.updatedAt);
  });

  it("refuses a model the chosen connection cannot run", async () => {
    const f = await fixture();
    await expect(f.service.configure(f.companyId, "alice", { category: "everyday", connectionId: f.openai.connectionId, grantId: f.openai.grantId, model: "claude-opus-5-5" }))
      .rejects.toThrow(/does not run on/);
    expect(applyDefaultModelToNewAgent({ adapterType: "paperclip_runner", adapterConfig: {}, runtimeConfig: { aiConnection: { provider: "anthropic" } } },
      { category: "everyday", model: "gpt-6.2-sol", binding: null })).toBeNull();
  });
});
