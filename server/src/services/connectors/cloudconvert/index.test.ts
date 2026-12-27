import { describe, expect, it } from "vitest";
import { restConnectorFor } from "../rest-registry.js";
import {
  CLOUDCONVERT_API_URL,
  CLOUDCONVERT_METHOD,
  CLOUDCONVERT_TOOLS,
  cloudconvertClient,
  cloudconvertRisk,
  isCloudconvertConnection,
  isCurrentCloudconvertCatalogEntry,
  type CloudconvertRequest,
} from "./index.js";

const HEADERS = { Authorization: "Bearer cc_test_token_456" };
const JOB_UUID = "f2ad94e6-cc92-4865-802f-e54a19a7c4f7";
const TASK_UUID = "37d033c5-6502-4998-82f1-f58f38a3ebe5";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

describe("CloudConvert REST connector", () => {
  it("registers in REST_CONNECTORS and resolves via restConnectorFor", () => {
    const conn = {
      transport: "rest_api",
      config: {
        sourceTemplateKey: "cloudconvert",
        connectionMethodKey: CLOUDCONVERT_METHOD,
        url: CLOUDCONVERT_API_URL,
      },
    };
    expect(isCloudconvertConnection(conn)).toBe(true);
    expect(isCloudconvertConnection({ transport: "remote_mcp", config: conn.config })).toBe(false);
    expect(
      isCloudconvertConnection({
        transport: "rest_api",
        config: {
          sourceTemplateKey: "cloudconvert",
          connectionMethodKey: CLOUDCONVERT_METHOD,
          url: "https://evil.example/v2",
        },
      }),
    ).toBe(false);

    const registered = restConnectorFor(conn);
    expect(registered?.sourceTemplateKey).toBe("cloudconvert");
    expect(registered?.tools).toHaveLength(8);
    expect(CLOUDCONVERT_TOOLS.map((t) => t.name)).toEqual([
      "cloudconvert_get_current_user",
      "cloudconvert_list_jobs",
      "cloudconvert_get_job",
      "cloudconvert_list_tasks",
      "cloudconvert_get_task",
      "cloudconvert_list_convert_formats",
      "cloudconvert_create_job",
      "cloudconvert_cancel_task",
    ]);
    expect(cloudconvertRisk("cloudconvert_get_current_user")).toBe("read");
    expect(cloudconvertRisk("cloudconvert_create_job")).toBe("write");
    expect(cloudconvertRisk("cloudconvert_unknown")).toBe("write");
    expect(
      isCurrentCloudconvertCatalogEntry({
        toolName: "cloudconvert_get_current_user",
        versionHash: "wrong",
        schemaHash: null,
        riskLevel: "read",
      }),
    ).toBe(false);
  });

  it("probes and invokes all 8 tools with exact URLs, query filters, Bearer auth, and decoded JSON bodies", async () => {
    const captured: Array<{ url: string; method: string; auth: string | null; body: unknown }> = [];
    const mockReq: CloudconvertRequest = async (url, init) => {
      const h = new Headers(init.headers);
      captured.push({
        url,
        method: init.method ?? "GET",
        auth: h.get("authorization"),
        body: typeof init.body === "string" ? JSON.parse(init.body) : undefined,
      });

      if (url.endsWith("/users/me")) {
        return jsonResponse({ data: { id: 77942979, email: "dotta@paperclip.ing", credits: 9, paying: false } });
      }
      if (url.endsWith(`/tasks/${TASK_UUID}/cancel`) && init.method === "POST") {
        return jsonResponse({ data: { id: TASK_UUID, status: "error", code: "CANCELLED" } });
      }
      if (url.endsWith(`/jobs/${JOB_UUID}`)) {
        return jsonResponse({ data: { id: JOB_UUID, status: "finished", tasks: [] } });
      }
      if (url.endsWith(`/tasks/${TASK_UUID}`)) {
        return jsonResponse({ data: { id: TASK_UUID, operation: "export/url", status: "finished" } });
      }
      if (url.includes("/convert/formats")) {
        return jsonResponse({ data: [{ input_format: "txt", output_format: "pdf", engine: "libreoffice" }] });
      }
      if (url.includes("/jobs") && init.method === "POST") {
        return jsonResponse({ data: { id: JOB_UUID, status: "waiting", tag: "qa" } }, 201);
      }
      if (url.includes("/jobs")) {
        return jsonResponse({ data: [{ id: JOB_UUID, status: "finished" }], meta: { current_page: 1 } });
      }
      if (url.includes("/tasks")) {
        return jsonResponse({ data: [{ id: TASK_UUID, status: "finished" }], meta: { current_page: 1 } });
      }
      return jsonResponse({ error: "unexpected" }, 404);
    };

    const client = cloudconvertClient(HEADERS, mockReq);

    expect(await client.probe()).toMatchObject({ ok: true, user: { id: 77942979, credits: 9 } });
    expect(await client.invoke("cloudconvert_get_current_user", {})).toMatchObject({ ok: true });
    expect(await client.invoke("cloudconvert_list_jobs", { status: "finished", perPage: 5, page: 1 })).toMatchObject({
      count: 1,
    });
    expect(await client.invoke("cloudconvert_get_job", { jobId: JOB_UUID })).toMatchObject({
      job: { id: JOB_UUID },
    });
    expect(
      await client.invoke("cloudconvert_list_tasks", { jobId: JOB_UUID, operation: "export/url", perPage: 10 }),
    ).toMatchObject({ count: 1 });
    expect(await client.invoke("cloudconvert_get_task", { taskId: TASK_UUID })).toMatchObject({
      task: { id: TASK_UUID },
    });
    expect(
      await client.invoke("cloudconvert_list_convert_formats", { inputFormat: "txt", outputFormat: "pdf" }),
    ).toMatchObject({ count: 1 });
    expect(
      await client.invoke("cloudconvert_create_job", {
        tag: "qa",
        tasks: {
          "import-1": { operation: "import/url", url: "https://example.com/robots.txt" },
          "convert-1": { operation: "convert", input: "import-1", output_format: "pdf" },
        },
      }),
    ).toMatchObject({ job: { id: JOB_UUID, tag: "qa" } });
    expect(await client.invoke("cloudconvert_cancel_task", { taskId: TASK_UUID })).toMatchObject({
      task: { id: TASK_UUID },
    });

    expect(captured).toHaveLength(9);
    for (const req of captured) {
      expect(req.auth).toBe("Bearer cc_test_token_456");
    }
    expect(captured[0]).toMatchObject({ url: `${CLOUDCONVERT_API_URL}/users/me`, method: "GET" });
    expect(captured[2]!.url).toContain("filter%5Bstatus%5D=finished");
    expect(captured[3]).toMatchObject({ url: `${CLOUDCONVERT_API_URL}/jobs/${JOB_UUID}`, method: "GET" });
    expect(captured[4]!.url).toContain(`filter%5Bjob_id%5D=${JOB_UUID}`);
    expect(captured[5]).toMatchObject({ url: `${CLOUDCONVERT_API_URL}/tasks/${TASK_UUID}`, method: "GET" });
    expect(captured[6]!.url).toContain("filter%5Binput_format%5D=txt");
    expect(captured[7]).toMatchObject({
      url: `${CLOUDCONVERT_API_URL}/jobs`,
      method: "POST",
      body: {
        tag: "qa",
        tasks: {
          "import-1": { operation: "import/url", url: "https://example.com/robots.txt" },
          "convert-1": { operation: "convert", input: "import-1", output_format: "pdf" },
        },
      },
    });
    expect(captured[8]).toMatchObject({
      url: `${CLOUDCONVERT_API_URL}/tasks/${TASK_UUID}/cancel`,
      method: "POST",
    });
  });

  it("rejects missing credentials and invalid IDs/arguments with zero upstream requests", async () => {
    let calls = 0;
    const noop: CloudconvertRequest = async () => {
      calls += 1;
      return jsonResponse({ data: [] });
    };

    expect(() => cloudconvertClient({}, noop)).toThrow(/Reconnect CloudConvert/);
    expect(() => cloudconvertClient({ Authorization: "Bearer   " }, noop)).toThrow(/Reconnect CloudConvert/);

    const client = cloudconvertClient(HEADERS, noop);
    await expect(client.invoke("cloudconvert_unknown", {})).rejects.toMatchObject({ status: 404 });
    await expect(client.invoke("cloudconvert_get_job", { jobId: ".." })).rejects.toMatchObject({ status: 422 });
    await expect(client.invoke("cloudconvert_get_task", { taskId: "not-a-uuid" })).rejects.toMatchObject({
      status: 422,
    });
    await expect(client.invoke("cloudconvert_create_job", { tasks: {} })).rejects.toMatchObject({ status: 422 });
    expect(calls).toBe(0);
  });

  it("handles HTTP errors, redaction, non-array lists, incomplete 2xx writes, 4 MiB limit, and deadline exceeded", async () => {
    const unauth = cloudconvertClient(HEADERS, async () => jsonResponse({ message: "Unauthenticated" }, 401));
    await expect(unauth.probe()).rejects.toMatchObject({ status: 401 });

    const rateLimited = cloudconvertClient(HEADERS, async () => jsonResponse({ message: "Too Many Attempts" }, 429));
    await expect(rateLimited.probe()).rejects.toMatchObject({ status: 429 });

    const nonArray = cloudconvertClient(HEADERS, async () => jsonResponse({ data: { not: "array" } }, 200));
    await expect(nonArray.invoke("cloudconvert_list_jobs", {})).rejects.toMatchObject({
      status: 502,
      details: { code: "cloudconvert_invalid_response" },
    });

    const leaky = cloudconvertClient(HEADERS, async () =>
      jsonResponse({ data: { id: JOB_UUID, tag: "echo cc_test_token_456 here" } }),
    );
    const sanitized = await leaky.invoke("cloudconvert_get_job", { jobId: JOB_UUID });
    expect(JSON.stringify(sanitized)).not.toContain("cc_test_token_456");

    for (const badWrite of [
      () => jsonResponse(null, 200),
      () => jsonResponse([], 200),
      () => new Response(null, { status: 204 }),
      () => jsonResponse({ data: {} }, 201),
    ]) {
      const client = cloudconvertClient(HEADERS, async () => badWrite());
      await expect(
        client.invoke("cloudconvert_create_job", { tasks: { "t1": { operation: "convert" } } }),
      ).rejects.toMatchObject({ status: 502, details: { code: "cloudconvert_outcome_unknown" } });
    }

    const oversized = cloudconvertClient(
      HEADERS,
      async () =>
        new Response("x".repeat(4 * 1024 * 1024 + 64), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
    );
    await expect(oversized.probe()).rejects.toMatchObject({
      status: 502,
      details: { code: "cloudconvert_output_limit" },
    });

    const expired = cloudconvertClient(
      HEADERS,
      async () => jsonResponse({ data: { id: 1 } }),
      AbortSignal.timeout(30_000),
      Date.now() - 1,
    );
    await expect(expired.probe()).rejects.toMatchObject({
      status: 504,
      details: { code: "cloudconvert_deadline_exceeded" },
    });
  });
});
