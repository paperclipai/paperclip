import { describe, expect, it } from "vitest";
import {
  CONVEX_METHOD,
  CONVEX_TOOLS,
  convexClient,
  convexRisk,
  isConvexConnection,
  isCurrentConvexCatalogEntry,
  parseConvexBaseUrl,
} from "./index.js";
import { descriptorHash, stableHash } from "../../tool-catalog-hash.js";
import { restConnectorFor } from "../rest-registry.js";
import { HttpError } from "../../../errors.js";
import {
  healthFailureHttpStatus,
  sanitizeHttpFailure,
} from "../../tool-access/catalog/failures.js";

const VALID_URL = "https://silent-echidna-542.convex.cloud";
const VALID_KEY = "dev:silent-echidna-542|test-deploy-key-value-0001";
const AUTH_HEADERS = { Authorization: `Convex ${VALID_KEY}` };

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

describe("convex deployment REST connector", () => {
  it("matches only convex rest_api connections on canonical *.convex.cloud URLs", () => {
    expect(parseConvexBaseUrl("https://silent-echidna-542.convex.cloud/")).toBe(VALID_URL);
    expect(parseConvexBaseUrl("http://silent-echidna-542.convex.cloud")).toBeNull();
    expect(parseConvexBaseUrl("https://evil.example.com")).toBeNull();
    expect(parseConvexBaseUrl("https://silent-echidna-542.convex.cloud:8443")).toBeNull();
    expect(parseConvexBaseUrl("https://silent-echidna-542.convex.cloud/extra")).toBeNull();

    expect(isConvexConnection({
      transport: "rest_api",
      config: { sourceTemplateKey: "convex", connectionMethodKey: CONVEX_METHOD, url: VALID_URL },
    })).toBe(true);
    expect(isConvexConnection({
      transport: "rest_api",
      config: {
        sourceTemplateKey: "convex",
        connectionMethodKey: CONVEX_METHOD,
        url: "https://{deployment}.convex.cloud",
        methodConfig: { deployment: "silent-echidna-542" },
      },
    })).toBe(true);
    expect(isConvexConnection({
      transport: "rest_api",
      config: { sourceTemplateKey: "convex", connectionMethodKey: "other-method", url: VALID_URL },
    })).toBe(false);
    expect(isConvexConnection({
      transport: "rest_api",
      config: { sourceTemplateKey: "convex", connectionMethodKey: CONVEX_METHOD, url: "https://evil.example.com" },
    })).toBe(false);

    const registered = restConnectorFor({
      transport: "rest_api",
      config: { sourceTemplateKey: "convex", connectionMethodKey: CONVEX_METHOD, url: VALID_URL },
    });
    expect(registered?.sourceTemplateKey).toBe("convex");
  });

  it("validates current catalog entry hashes and risk levels for all 9 tools", () => {
    expect(CONVEX_TOOLS).toHaveLength(9);
    for (const tool of CONVEX_TOOLS) {
      const risk = convexRisk(tool.name);
      expect(isCurrentConvexCatalogEntry({
        toolName: tool.name,
        versionHash: descriptorHash(tool, risk),
        schemaHash: stableHash(tool.inputSchema),
        riskLevel: risk,
      })).toBe(true);
    }
    expect(convexRisk("convex_list_tables")).toBe("read");
    expect(convexRisk("convex_run_query")).toBe("read");
    expect(convexRisk("convex_run_mutation")).toBe("write");
    expect(convexRisk("convex_run_action")).toBe("write");
    expect(convexRisk("convex_update_env_vars")).toBe("write");
    expect(convexRisk("unknown_tool")).toBe("destructive");
  });

  it("executes probe and all 9 tools with Convex auth header, exact payloads, and secret redaction", async () => {
    const calls: Array<{ url: string; method: string; auth?: string; body?: Record<string, unknown> }> = [];
    const client = convexClient(VALID_URL, AUTH_HEADERS, async (url, init) => {
      const hdrs = init.headers as Record<string, string>;
      const parsedBody = init.body ? JSON.parse(String(init.body)) as Record<string, unknown> : undefined;
      calls.push({ url, method: init.method ?? "GET", auth: hdrs.Authorization, body: parsedBody });

      if (url === `${VALID_URL}/api/shapes2`) {
        return jsonResponse({ tasks: { type: "Object" } });
      }
      if (url === `${VALID_URL}/api/v1/update_environment_variables`) {
        return new Response("", { status: 200 });
      }
      if (url === `${VALID_URL}/api/query`) {
        const fn = parsedBody?.path;
        if (fn === "_system/frontend/deploymentState:deploymentState") {
          return jsonResponse({ status: "success", value: { state: `running ${VALID_KEY}` } });
        }
        if (fn === "_system/frontend/getTableMapping") {
          return jsonResponse({ status: "success", value: { "539": "_scheduled_jobs", "540": "tasks" } });
        }
        if (fn === "_system/cli/modules:apiSpec") {
          return jsonResponse({ status: "success", value: [{ identifier: "tasks:list", functionType: "Query" }] });
        }
        if (fn === "_system/frontend/listEnvironmentVariables") {
          return jsonResponse({ status: "success", value: [{ name: "OPENAI_API_KEY", value: "sk-live-secret" }] });
        }
        if (fn === "tasks:list") {
          return jsonResponse({ status: "success", value: [{ _id: "t1", title: "Ship Convex" }] });
        }
      }
      if (url === `${VALID_URL}/api/mutation`) {
        return jsonResponse({ status: "success", value: "t2" });
      }
      if (url === `${VALID_URL}/api/action`) {
        return jsonResponse({ status: "success", value: { ok: true } });
      }
      return jsonResponse({}, 404);
    });

    const probe = await client.probe() as { deployment: string; state: string };
    expect(probe.deployment).toBe("silent-echidna-542.convex.cloud");
    expect(probe.state).not.toContain(VALID_KEY);

    const state = await client.invoke("convex_get_deployment_state", {}) as { state: string };
    expect(state.state).toContain("[REDACTED]");

    const tables = await client.invoke("convex_list_tables", {}) as { tables: Array<{ id: string; name: string }> };
    expect(tables.tables).toEqual([
      { id: "539", name: "_scheduled_jobs" },
      { id: "540", name: "tasks" },
    ]);

    const shapes = await client.invoke("convex_get_shapes", {}) as { shapes: Record<string, unknown> };
    expect(shapes.shapes).toEqual({ tasks: { type: "Object" } });

    const fns = await client.invoke("convex_list_functions", {}) as { functions: Array<{ identifier: string }> };
    expect(fns.functions[0]?.identifier).toBe("tasks:list");

    const envVars = await client.invoke("convex_list_env_vars", {}) as { variables: Array<{ name: string }> };
    expect(envVars.variables).toEqual([{ name: "OPENAI_API_KEY" }]);
    expect(JSON.stringify(envVars)).not.toContain("sk-live-secret");

    const qRes = await client.invoke("convex_run_query", { path: "tasks:list", args: { limit: 10 } }) as { value: Array<{ _id: string }> };
    expect(qRes.value[0]?._id).toBe("t1");

    const mRes = await client.invoke("convex_run_mutation", { path: "tasks:create", args: { title: "New" } }) as { value: string };
    expect(mRes.value).toBe("t2");

    const aRes = await client.invoke("convex_run_action", { path: "ai:ping", args: { text: "hi" } }) as { value: { ok: boolean } };
    expect(aRes.value.ok).toBe(true);

    const uRes = await client.invoke("convex_update_env_vars", {
      changes: [{ name: "APP_MODE", value: "sandbox" }, { name: "OLD_VAR", value: null }],
    }) as { updated: Array<{ name: string; action: string }> };
    expect(uRes.updated).toEqual([
      { name: "APP_MODE", action: "set" },
      { name: "OLD_VAR", action: "deleted" },
    ]);

    expect(calls.every((c) => c.auth === `Convex ${VALID_KEY}`)).toBe(true);
    expect(calls[3]?.method).toBe("GET");
    expect(calls[7]?.url).toBe(`${VALID_URL}/api/mutation`);
    expect(calls[7]?.body).toEqual({ path: "tasks:create", args: { title: "New" }, format: "json" });
    expect(calls[8]?.url).toBe(`${VALID_URL}/api/action`);
    expect(calls[8]?.body).toEqual({ path: "ai:ping", args: { text: "hi" }, format: "json" });
    expect(calls[9]?.url).toBe(`${VALID_URL}/api/v1/update_environment_variables`);
    expect(calls[9]?.body).toEqual({ changes: [{ name: "APP_MODE", value: "sandbox" }, { name: "OLD_VAR", value: null }] });
  });

  it("rejects invalid URLs, missing keys, invalid arguments, Convex function errors, bad shapes, HTTP errors, and >4 MiB responses", async () => {
    expect(() => convexClient("https://evil.example.com", AUTH_HEADERS, async () => jsonResponse({}))).toThrow(/Invalid Convex/);
    expect(() => convexClient(VALID_URL, {}, async () => jsonResponse({}))).toThrow(/Reconnect Convex/);

    const client = convexClient(VALID_URL, AUTH_HEADERS, async () => jsonResponse({}));
    await expect(client.invoke("convex_unknown", {})).rejects.toThrow(/not found/);
    await expect(client.invoke("convex_run_query", { path: "bad path with spaces" })).rejects.toThrow(/Invalid Convex/);
    await expect(client.invoke("convex_run_query", { path: "_system/frontend/listEnvironmentVariables" })).rejects.toThrow(/Invalid Convex/);
    await expect(client.invoke("convex_run_mutation", { path: "_system/frontend/updateEnvironmentVariables" })).rejects.toThrow(/Invalid Convex/);
    await expect(client.invoke("convex_run_action", { path: "/_system/internal:run" })).rejects.toThrow(/Invalid Convex/);
    await expect(client.invoke("convex_update_env_vars", { changes: [{ name: "1BAD", value: "x" }] })).rejects.toThrow(/Invalid Convex/);

    const fnErr = convexClient(VALID_URL, AUTH_HEADERS, async () => jsonResponse({ status: "error", errorMessage: "No function" }));
    await expect(fnErr.invoke("convex_run_query", { path: "missing:fn" })).rejects.toThrow(/function execution failed/);

    const badList = convexClient(VALID_URL, AUTH_HEADERS, async () => jsonResponse({ status: "success", value: { not: "an array" } }));
    await expect(badList.invoke("convex_list_functions", {})).rejects.toThrow(/unexpected list response/);

    const err401 = convexClient(VALID_URL, AUTH_HEADERS, async () => jsonResponse({ message: "Unauthorized" }, 401));
    await expect(err401.probe()).rejects.toThrow(/Convex denied access/);

    const huge = convexClient(VALID_URL, AUTH_HEADERS, async () => new Response("x".repeat(4 * 1024 * 1024 + 64), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    }));
    await expect(huge.invoke("convex_get_shapes", {})).rejects.toThrow(/exceeded 4 MiB/);
  });

  it("reports a deployment name Convex does not know as a setup failure, not a server fault", async () => {
    // Convex answers 404 with an empty body for a deployment name that does
    // not exist. That is a typo in the connection, not a Paperclip outage.
    const missing = convexClient(VALID_URL, AUTH_HEADERS, async () => new Response("", { status: 404 }));
    const error = await missing.probe().catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(HttpError);
    expect((error as HttpError).message).toMatch(/no deployment named "silent-echidna-542"/);
    expect((error as HttpError).message).not.toMatch(/function path/);
    expect((error as HttpError).message).not.toContain(VALID_KEY);

    const failure = sanitizeHttpFailure(error);
    expect(failure.message).toBe((error as HttpError).message);
    expect(healthFailureHttpStatus(failure)).toBe(422);

    // An action call keeps its own message: there the path is the likely cause.
    await expect(missing.invoke("convex_run_query", { path: "tasks:list" })).rejects.toThrow(/function path/);

    // Real outages still count as server faults.
    const outage = convexClient(VALID_URL, AUTH_HEADERS, async () => new Response("", { status: 503 }));
    const outageFailure = sanitizeHttpFailure(await outage.probe().catch((caught: unknown) => caught));
    expect(healthFailureHttpStatus(outageFailure)).toBe(502);
  });

  it("handles stalled requests (timeout/abort) and interrupted responses for both read and write paths", async () => {
    const stalledRequest = (_url: string, init: RequestInit) => new Promise<Response>((_resolve, reject) => {
      init.signal?.addEventListener("abort", () => {
        reject(Object.assign(new Error("The operation was aborted"), { name: "AbortError" }));
      }, { once: true });
    });

    const stalledRead = convexClient(VALID_URL, AUTH_HEADERS, stalledRequest, { deadlineAt: Date.now() + 25 });
    await expect(stalledRead.invoke("convex_list_tables", {})).rejects.toThrow(/timed out/i);

    const stalledWrite = convexClient(VALID_URL, AUTH_HEADERS, stalledRequest, { deadlineAt: Date.now() + 25 });
    await expect(stalledWrite.invoke("convex_run_mutation", { path: "tasks:create", args: {} })).rejects.toThrow(/timed out|Inspect deployment state/i);

    const interrupted = convexClient(VALID_URL, AUTH_HEADERS, async () => {
      const stream = new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode("{\"status\":\"success\""));
          controller.error(new Error("connection reset by peer"));
        },
      });
      return new Response(stream, {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    });
    await expect(interrupted.invoke("convex_list_tables", {})).rejects.toThrow(/interrupted/i);
    await expect(interrupted.invoke("convex_run_mutation", { path: "tasks:create", args: {} })).rejects.toThrow(/interrupted/i);
  });
});
