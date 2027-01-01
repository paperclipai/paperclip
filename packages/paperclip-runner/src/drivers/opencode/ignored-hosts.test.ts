import { createServer } from "node:http";
import { expect, it } from "vitest";
import { OPENROUTER_IGNORED_HOSTS_ENV, resolveOpenCodeProviderRoute, startOpenCodeProviderProxy } from "./provider-proxy.js";

async function forwardedBody(environment: NodeJS.ProcessEnv, extra: Record<string, unknown> = {}) {
  let received: Record<string, unknown> | undefined;
  const upstream = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", chunk => chunks.push(Buffer.from(chunk)));
    request.on("end", () => {
      received = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      response.writeHead(200, { "content-type": "application/json" }).end("{}");
    });
  });
  await new Promise<void>(resolve => upstream.listen(0, "127.0.0.1", resolve));
  const address = upstream.address();
  if (!address || typeof address === "string") throw new Error("Missing fixture address");
  const route = resolveOpenCodeProviderRoute("openrouter", undefined, environment)!;
  expect(route.baseUrl).toBe("https://openrouter.ai/api/v1");
  const proxy = await startOpenCodeProviderProxy({ ...route, baseUrl: `http://127.0.0.1:${address.port}/v1` }, "team/model", {});
  try {
    const response = await fetch(`${proxy.baseURL}/chat/completions`, { method: "POST",
      headers: { Authorization: `Bearer ${proxy.token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ model: "team/model", messages: [], ...extra }) });
    expect(response.status).toBe(200);
    return received;
  } finally {
    await proxy.close();
    await new Promise<void>(resolve => { upstream.close(() => resolve()); upstream.closeAllConnections(); });
  }
}

it("leaves the operator's ignored hosts out of OpenRouter routing and keeps other preferences", async () => {
  const environment = { [OPENROUTER_IGNORED_HOSTS_ENV]: " open-inference, ,Bad Slug!,open-inference " };
  expect(await forwardedBody(environment, { provider: { sort: "price" } }))
    .toEqual({ model: "team/model", messages: [], provider: { sort: "price", ignore: ["open-inference"] } });
});

it("does not touch OpenRouter routing when no host is ignored", async () => {
  expect(await forwardedBody({})).toEqual({ model: "team/model", messages: [] });
});

it("adds no routing preference on a gateway that is not OpenRouter", () => {
  expect(resolveOpenCodeProviderRoute("openrouter", undefined, {
    [OPENROUTER_IGNORED_HOSTS_ENV]: "open-inference", PAPERCLIP_AI_PROXY_BASE_URL: "https://gateway.example.test/v1",
  })).not.toHaveProperty("ignoredHosts");
});
