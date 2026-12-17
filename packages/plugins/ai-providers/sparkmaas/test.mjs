import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { afterEach, test } from "node:test";
import {
  aiProviderCatalogResultSchema, aiProviderPluginAppDefinition, aiProviderRuntimeResultSchema,
  appDefinitionSchema, pluginManifestV1Schema,
} from "../../../shared/dist/index.js";
import manifest from "./dist/manifest.js";
import plugin from "./dist/worker.js";

const provider = plugin.definition;
const scope = { companyId: "one", connectionId: "connection", grantId: "grant", agentId: "agent", protocol: "chat", isProbe: false };
const secret = randomUUID();
const ref = { type: "secret_ref", secretId: randomUUID() };
const context = {
  config: { get: async () => ({ apiKey: ref }) },
  secrets: { resolve: async () => secret },
};
const send = (lease, body, token = lease.apiKey) => fetch(lease.baseUrl + "/chat/completions", {
  method: "POST", headers: { authorization: "Bearer " + token }, body: JSON.stringify(body),
});
const prepare = async (params = {}) => aiProviderRuntimeResultSchema.parse(
  await provider.onPrepareAiProviderRuntime({ ...scope, ...params }),
);
afterEach(() => provider.onShutdown());

test("the host accepts the plugin, catalog and generated gallery entry", async () => {
  pluginManifestV1Schema.parse(manifest);
  const app = appDefinitionSchema.parse(aiProviderPluginAppDefinition(manifest.id, manifest.aiProvider));
  assert.equal(app.branding.logoUrl, "/brands/apps/sparkmaas.svg");
  assert.deepEqual(app.aiProvider, { pluginKey: manifest.id, protocol: "chat" });
  assert.deepEqual(manifest.aiProvider.harnesses, ["opencode_local", "hermes_local"]);
  const catalog = aiProviderCatalogResultSchema.parse(await provider.onGetAiProviderCatalog());
  assert.equal(catalog.defaultModel, "spark-x2.6");
  assert.deepEqual(catalog.models.map(m => m.id), ["spark-x2.6", "spark-x2.6-4b"]);
});

test("rejects unsupported routes and missing or raw company secrets", async () => {
  await provider.setup(context);
  await assert.rejects(prepare({ protocol: "messages" }), /chat model/);
  await assert.rejects(prepare({ model: "unknown" }), /chat model/);
  for (const apiKey of [undefined, null, "", secret, {}]) {
    await provider.setup({ ...context, config: { get: async () => ({ apiKey }) } });
    await assert.rejects(prepare(), /company API key reference/);
  }
  await provider.setup({ ...context, secrets: { resolve: async () => { throw new Error(secret); } } });
  await assert.rejects(prepare(), err => !err.message.includes(secret));
});

for (const model of ["spark-x2.6", "spark-x2.6-4b"]) {
  test(model + " forwards chat and streamed tool calls with model-scoped credentials", async t => {
    const calls = [];
    await provider.setup({ ...context, secrets: { resolve: async (binding, options) => {
      assert.deepEqual(binding, ref);
      assert.deepEqual(options, { companyId: "one", configPath: "apiKey" });
      return secret;
    } } });
    const lease = await prepare({ model: "paperclip/" + model });
    assert.equal(lease.model, model);
    assert.ok(!JSON.stringify(lease).includes(secret));
    assert.match(lease.baseUrl, /^http:\/\/127\.0\.0\.1:\d+\/v1$/);
    const original = fetch;
    const sse = 'data: {"choices":[{"delta":{"tool_calls":[]}}]}\n\ndata: [DONE]\n\n';
    t.mock.method(globalThis, "fetch", async (url, init) => {
      if (url.startsWith(lease.baseUrl)) return original(url, init);
      assert.equal(url, "https://maas-api.cn-huabei-1.xf-yun.com/v2/chat/completions");
      assert.equal(init.redirect, "error");
      assert.equal(init.headers.authorization, "Bearer " + secret);
      const body = JSON.parse(init.body);
      calls.push(body);
      return body.stream ? new Response(sse, { headers: { "content-type": "text/event-stream" } }) : Response.json({ ok: true });
    });
    const messages = [{ role: "user", content: ' 星火 "hello"\n\\ ' }];
    const tools = [{ type: "function", function: { name: "read", parameters: { type: "object" } } }];
    const request = { model, messages, tools, stream: true, max_tokens: 128 };
    assert.equal((await send(lease, request, "wrong")).status, 401);
    assert.equal((await send(lease, { ...request, model: "other" })).status, 400);
    assert.equal(calls.length, 0);
    const streamed = await send(lease, request);
    assert.equal(streamed.headers.get("content-type"), "text/event-stream");
    assert.equal(await streamed.text(), sse);
    assert.deepEqual(calls[0], {
      model, messages, tools, stream: true, max_completion_tokens: 128,
      top_p: 0.95, temperature: 1, thinking: { type: "disabled" },
    });
    const thinking = { type: "enabled" };
    for (const budget of [0, 1, 8192, 8193]) {
      const result = await send(lease, { model, messages, max_tokens: 128, max_completion_tokens: budget, thinking });
      assert.deepEqual(await result.json(), { ok: true });
      assert.equal(calls.at(-1).max_completion_tokens, budget);
      assert.deepEqual(calls.at(-1).thinking, thinking);
      assert.ok(!("max_tokens" in calls.at(-1)));
    }
    await send(lease, { model, messages });
    assert.equal(calls.at(-1).max_completion_tokens, 8192);
  });
}

test("preserves upstream errors and hides transport diagnostics", async t => {
  await provider.setup(context);
  const lease = await prepare({ isProbe: true });
  const original = fetch;
  let attempt = 0;
  t.mock.method(globalThis, "fetch", async (url, init) => {
    if (url.startsWith(lease.baseUrl)) return original(url, init);
    if (attempt++) throw new Error(secret);
    return new Response("rate limited", { status: 429 });
  });
  const first = await send(lease, { model: lease.model });
  assert.equal(first.status, 429);
  assert.equal(await first.text(), "rate limited");
  const second = await send(lease, { model: lease.model });
  assert.equal(second.status, 502);
  assert.equal(await second.text(), "");
});

test("revocation, config changes and shutdown close only the intended endpoints", async () => {
  await provider.setup(context);
  const a = await prepare();
  const b = await prepare({ companyId: "two" });
  const c = await prepare();
  const probe = lease => send(lease, {}, "wrong");
  assert.notEqual(a.apiKey, b.apiKey);
  await provider.onRevokeAiProviderRuntime({ ...scope, companyId: "two", leaseId: a.leaseId });
  assert.equal((await probe(a)).status, 401);
  await provider.onRevokeAiProviderRuntime({ ...scope, leaseId: a.leaseId });
  await assert.rejects(probe(a));
  assert.equal((await probe(c)).status, 401);
  await provider.onConfigChanged({}, { companyId: "one" });
  await assert.rejects(probe(c));
  assert.equal((await probe(b)).status, 401);
  await provider.onShutdown();
  await assert.rejects(probe(b));
});

test("closing a lease aborts an outstanding streamed request", { timeout: 5000 }, async t => {
  await provider.setup(context);
  const lease = await prepare();
  const original = fetch;
  const aborted = Promise.withResolvers();
  t.mock.method(globalThis, "fetch", async (url, init) => {
    if (url.startsWith(lease.baseUrl)) return original(url, init);
    init.signal.addEventListener("abort", () => aborted.resolve(), { once: true });
    return new Response(new ReadableStream({
      start(controller) { controller.enqueue(new TextEncoder().encode("data: first\n\n")); },
    }), { headers: { "content-type": "text/event-stream" } });
  });
  const response = await send(lease, { model: lease.model, stream: true });
  const reader = response.body.getReader();
  assert.equal(new TextDecoder().decode((await reader.read()).value), "data: first\n\n");
  await provider.onRevokeAiProviderRuntime({ companyId: scope.companyId, connectionId: scope.connectionId });
  await aborted.promise;
  await assert.rejects(reader.read());
});

test("a revoked preparation cannot issue credentials after secret resolution", async () => {
  const started = Promise.withResolvers();
  const key = Promise.withResolvers();
  await provider.setup({ ...context, secrets: { resolve: () => {
    started.resolve();
    return key.promise;
  } } });
  const pending = prepare();
  await started.promise;
  await provider.onRevokeAiProviderRuntime({ companyId: scope.companyId, connectionId: scope.connectionId });
  key.resolve(secret);
  await assert.rejects(pending, /Could not prepare/);
});

test("long runs keep the same endpoint until the host releases it", async t => {
  await provider.setup(context);
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const lease = await prepare();
  t.mock.timers.tick(2 * 60 * 60 * 1000);
  t.mock.timers.reset();
  assert.equal(lease.expiresAt, undefined);
  // A mismatched model reaches the authenticated route but never leaves the worker.
  assert.equal((await send(lease, { model: "other" })).status, 400);
  await provider.onRevokeAiProviderRuntime({ ...scope, leaseId: lease.leaseId });
  await assert.rejects(send(lease, {}));
});
