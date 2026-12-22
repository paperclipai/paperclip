import { describe, expect, it } from "vitest";
import { descriptorHash, stableHash } from "../../tool-catalog-hash.js";
import { restConnectorFor } from "../rest-registry.js";
import {
  BUGSNAG_API_URL,
  BUGSNAG_METHOD,
  BUGSNAG_TOOLS,
  bugsnagClient,
  bugsnagRisk,
  isBugsnagConnection,
  isCurrentBugsnagCatalogEntry,
  type BugsnagRequest,
} from "./index.js";

const HEADERS = { Authorization: "Bearer bugsnag_pat_secret_12345" };

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

describe("Bugsnag REST connector", () => {
  it("registers in REST_CONNECTORS and resolves via restConnectorFor", () => {
    const conn = {
      transport: "rest_api",
      config: { sourceTemplateKey: "bugsnag", connectionMethodKey: BUGSNAG_METHOD, url: BUGSNAG_API_URL },
    };
    expect(isBugsnagConnection(conn)).toBe(true);
    expect(
      isBugsnagConnection({
        transport: "rest_api",
        config: { sourceTemplateKey: "bugsnag", connectionMethodKey: BUGSNAG_METHOD, url: `${BUGSNAG_API_URL}/` },
      }),
    ).toBe(true);
    expect(isBugsnagConnection({ transport: "remote_mcp", config: conn.config })).toBe(false);
    expect(
      isBugsnagConnection({
        transport: "rest_api",
        config: { sourceTemplateKey: "bugsnag", connectionMethodKey: BUGSNAG_METHOD, url: "https://evil.example" },
      }),
    ).toBe(false);

    const registered = restConnectorFor(conn);
    expect(registered?.sourceTemplateKey).toBe("bugsnag");
    expect(registered?.tools).toHaveLength(8);
    expect(BUGSNAG_TOOLS.map((t) => t.name)).toEqual([
      "bugsnag_list_organizations",
      "bugsnag_list_projects",
      "bugsnag_list_collaborators",
      "bugsnag_list_errors",
      "bugsnag_get_error",
      "bugsnag_list_releases",
      "bugsnag_update_error",
      "bugsnag_create_comment",
    ]);

    const expectedRisks: Record<string, "read" | "write"> = {
      bugsnag_list_organizations: "read",
      bugsnag_list_projects: "read",
      bugsnag_list_collaborators: "read",
      bugsnag_list_errors: "read",
      bugsnag_get_error: "read",
      bugsnag_list_releases: "read",
      bugsnag_update_error: "write",
      bugsnag_create_comment: "write",
    };
    for (const tool of BUGSNAG_TOOLS) {
      const riskLevel = expectedRisks[tool.name];
      expect(riskLevel).toBeDefined();
      expect(bugsnagRisk(tool.name)).toBe(riskLevel);
      expect(registered?.risk(tool.name)).toBe(riskLevel);
      expect(
        isCurrentBugsnagCatalogEntry({
          toolName: tool.name,
          versionHash: descriptorHash(tool, riskLevel),
          schemaHash: stableHash(tool.inputSchema),
          riskLevel,
        }),
      ).toBe(true);
    }
    expect(bugsnagRisk("bugsnag_unknown")).toBe("write");
    expect(
      isCurrentBugsnagCatalogEntry({
        toolName: "bugsnag_list_organizations",
        versionHash: "wrong",
        schemaHash: null,
        riskLevel: "read",
      }),
    ).toBe(false);
  });

  it("probes and invokes all 8 tools with exact URLs, token auth, X-Version header, and decoded JSON bodies", async () => {
    const captured: Array<{
      url: string;
      method: string;
      auth: string | null;
      version: string | null;
      body: unknown;
    }> = [];

    const mockReq: BugsnagRequest = async (url, init) => {
      const h = new Headers(init.headers);
      captured.push({
        url,
        method: init.method ?? "GET",
        auth: h.get("authorization"),
        version: h.get("x-version"),
        body: typeof init.body === "string" ? JSON.parse(init.body) : undefined,
      });

      if (url.includes("/user/organizations")) {
        return jsonResponse([{ id: "6b1e4647f28dd80015c4f3f6", name: "Paperclip Sandbox", slug: "paperclip-sandbox" }]);
      }
      if (url.includes("/organizations/6b1e4647f28dd80015c4f3f6/projects")) {
        return jsonResponse([
          {
            id: "6b1e465eb1c03b00155dad19",
            name: "Paperclip Sandbox",
            slug: "paperclip-sandbox",
            type: "node",
            api_key: "notifier_key_must_be_stripped",
          },
        ]);
      }
      if (url.includes("/organizations/6b1e4647f28dd80015c4f3f6/collaborators")) {
        return jsonResponse([{ id: "collab1", name: "Dotta" }]);
      }
      if (url.includes("/errors/err123/comments") && init.method === "POST") {
        return jsonResponse({ id: "cmt456", message: "Investigating root cause" }, 201);
      }
      if (url.endsWith("/errors/err123") && init.method === "PATCH") {
        return jsonResponse({ id: "err123", status: "fixed", severity: "warning" });
      }
      if (url.endsWith("/errors/err123")) {
        return jsonResponse({ id: "err123", error_class: "TypeError", status: "open" });
      }
      if (url.includes("/projects/6b1e465eb1c03b00155dad19/errors")) {
        return jsonResponse([{ id: "err123", error_class: "TypeError" }]);
      }
      if (url.includes("/projects/6b1e465eb1c03b00155dad19/releases")) {
        return jsonResponse([{ id: "rel1", app_version: "1.2.3" }]);
      }
      return jsonResponse({ errors: ["unexpected"] }, 404);
    };

    const client = bugsnagClient(HEADERS, mockReq);

    expect(await client.probe()).toEqual({
      ok: true,
      organizationCount: 1,
      organization: { id: "6b1e4647f28dd80015c4f3f6", name: "Paperclip Sandbox", slug: "paperclip-sandbox" },
    });
    expect(await client.invoke("bugsnag_list_organizations", { perPage: 10, admin: true })).toMatchObject({ count: 1 });
    const projectsRes = (await client.invoke("bugsnag_list_projects", {
      organizationId: "6b1e4647f28dd80015c4f3f6",
      perPage: 10,
      sort: "name",
      direction: "asc",
      query: "sandbox",
    })) as { count: number; projects: Array<Record<string, unknown>> };
    expect(projectsRes.count).toBe(1);
    expect(projectsRes.projects[0]).not.toHaveProperty("api_key");
    expect(
      await client.invoke("bugsnag_list_collaborators", { organizationId: "6b1e4647f28dd80015c4f3f6", perPage: 5 }),
    ).toMatchObject({ count: 1 });
    expect(
      await client.invoke("bugsnag_list_errors", {
        projectId: "6b1e465eb1c03b00155dad19",
        perPage: 20,
        sort: "last_seen",
        direction: "desc",
      }),
    ).toMatchObject({ count: 1 });
    expect(
      await client.invoke("bugsnag_get_error", { projectId: "6b1e465eb1c03b00155dad19", errorId: "err123" }),
    ).toMatchObject({ error: { id: "err123", error_class: "TypeError" } });
    expect(
      await client.invoke("bugsnag_list_releases", {
        projectId: "6b1e465eb1c03b00155dad19",
        perPage: 5,
        releaseStage: "production",
      }),
    ).toMatchObject({ count: 1 });
    expect(
      await client.invoke("bugsnag_update_error", {
        projectId: "6b1e465eb1c03b00155dad19",
        errorId: "err123",
        operation: "override_severity",
        severity: "warning",
      }),
    ).toEqual({ error: { id: "err123", status: "fixed", severity: "warning" } });
    expect(
      await client.invoke("bugsnag_create_comment", {
        projectId: "6b1e465eb1c03b00155dad19",
        errorId: "err123",
        message: "Investigating root cause",
      }),
    ).toEqual({ comment: { id: "cmt456", message: "Investigating root cause" } });

    expect(captured).toHaveLength(9);
    for (const req of captured) {
      expect(req.auth).toBe("token bugsnag_pat_secret_12345");
      expect(req.version).toBe("2");
    }
    expect(captured[0]!.url).toBe(`${BUGSNAG_API_URL}/user/organizations?per_page=1`);
    expect(captured[1]!.url).toBe(`${BUGSNAG_API_URL}/user/organizations?per_page=10&admin=true`);
    expect(captured[2]!.url).toBe(
      `${BUGSNAG_API_URL}/organizations/6b1e4647f28dd80015c4f3f6/projects?per_page=10&sort=name&direction=asc&q=sandbox`,
    );
    expect(captured[7]).toMatchObject({
      method: "PATCH",
      url: `${BUGSNAG_API_URL}/projects/6b1e465eb1c03b00155dad19/errors/err123`,
      body: { operation: "override_severity", severity: "warning" },
    });
    expect(captured[8]).toMatchObject({
      method: "POST",
      url: `${BUGSNAG_API_URL}/projects/6b1e465eb1c03b00155dad19/errors/err123/comments`,
      body: { message: "Investigating root cause" },
    });
  });

  it("rejects missing credentials and invalid IDs or arguments with zero upstream requests", async () => {
    let calls = 0;
    const noop: BugsnagRequest = async () => {
      calls += 1;
      return jsonResponse([]);
    };

    expect(() => bugsnagClient({}, noop)).toThrow(/Reconnect Bugsnag/);
    expect(() => bugsnagClient({ Authorization: "Bearer   " }, noop)).toThrow(/Reconnect Bugsnag/);

    const client = bugsnagClient(HEADERS, noop);
    await expect(client.invoke("bugsnag_unknown", {})).rejects.toMatchObject({ status: 404 });
    await expect(client.invoke("bugsnag_list_projects", { organizationId: ".." })).rejects.toMatchObject({
      status: 422,
    });
    await expect(client.invoke("bugsnag_get_error", { projectId: "proj1", errorId: "a/b" })).rejects.toMatchObject({
      status: 422,
    });
    await expect(
      client.invoke("bugsnag_update_error", { projectId: "proj1", errorId: "err1", operation: "override_severity" }),
    ).rejects.toMatchObject({ status: 422 });
    await expect(
      client.invoke("bugsnag_list_releases", { projectId: "proj1", perPage: 11 }),
    ).rejects.toMatchObject({ status: 422 });
    expect(calls).toBe(0);
  });

  it("handles HTTP errors, redaction, non-array lists, incomplete 2xx writes, 4 MiB limit, and mid-flight abort", async () => {
    const unauthorized = bugsnagClient(HEADERS, async () => jsonResponse({ errors: ["Invalid token"] }, 401));
    await expect(unauthorized.probe()).rejects.toMatchObject({ status: 401 });

    const rateLimited = bugsnagClient(HEADERS, async () => jsonResponse({ errors: ["Rate limit"] }, 429));
    await expect(rateLimited.probe()).rejects.toMatchObject({ status: 429 });

    const leaky = bugsnagClient(HEADERS, async () =>
      jsonResponse([{ id: "org1", name: "Leaked bugsnag_pat_secret_12345" }]),
    );
    const sanitized = (await leaky.invoke("bugsnag_list_organizations", {})) as {
      organizations: Array<{ name: string }>;
    };
    expect(sanitized.organizations[0]!.name).not.toContain("bugsnag_pat_secret_12345");

    const badList = bugsnagClient(HEADERS, async () => jsonResponse({ not: "an array" }));
    await expect(badList.invoke("bugsnag_list_errors", { projectId: "proj1" })).rejects.toMatchObject({
      status: 502,
      details: { code: "bugsnag_bad_response" },
    });

    for (const badWriteRes of [
      () => jsonResponse(null),
      () => jsonResponse([]),
      () => new Response(null, { status: 204 }),
      () => jsonResponse({ status: "fixed" }),
    ]) {
      const incomplete = bugsnagClient(HEADERS, async () => badWriteRes());
      await expect(
        incomplete.invoke("bugsnag_update_error", { projectId: "proj1", errorId: "err1", operation: "fix" }),
      ).rejects.toMatchObject({ status: 502, details: { code: "bugsnag_outcome_unknown" } });
    }

    const huge = bugsnagClient(HEADERS, async () =>
      new Response(JSON.stringify([{ id: "x", blob: "a".repeat(4 * 1024 * 1024 + 64) }]), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
    );
    await expect(huge.invoke("bugsnag_list_organizations", {})).rejects.toMatchObject({
      status: 502,
      details: { code: "bugsnag_output_limit" },
    });

    const controller = new AbortController();
    const aborting = bugsnagClient(
      HEADERS,
      async (_url, init) => {
        controller.abort();
        if (init.signal?.aborted) {
          const err = new Error("Aborted");
          err.name = "AbortError";
          throw err;
        }
        return jsonResponse([]);
      },
      controller.signal,
    );
    await expect(aborting.probe()).rejects.toMatchObject({
      status: 504,
      details: { code: "bugsnag_deadline_exceeded" },
    });
  });

  it("preserves Link rel=next offset pagination across two pages and ignores off-host links", async () => {
    const urls: string[] = [];
    const paginated = bugsnagClient(HEADERS, async (url) => {
      urls.push(url);
      if (!url.includes("offset=")) {
        return new Response(JSON.stringify([{ id: "rel1", app_version: "1.0.0" }]), {
          status: 200,
          headers: {
            "Content-Type": "application/json",
            Link: `<${BUGSNAG_API_URL}/projects/proj1/releases?offset=cursor_page_2&per_page=10>; rel="next"`,
          },
        });
      }
      return new Response(JSON.stringify([{ id: "rel2", app_version: "0.9.0" }]), {
        status: 200,
        headers: {
          "Content-Type": "application/json",
          Link: `<https://evil.example/projects/proj1/releases?offset=evil_cursor>; rel="next"`,
        },
      });
    });

    const page1 = (await paginated.invoke("bugsnag_list_releases", { projectId: "proj1", perPage: 10 })) as {
      count: number;
      hasMore: boolean;
      nextOffset?: string;
    };
    expect(page1).toMatchObject({ count: 1, hasMore: true, nextOffset: "cursor_page_2" });

    const page2 = (await paginated.invoke("bugsnag_list_releases", {
      projectId: "proj1",
      perPage: 10,
      offset: page1.nextOffset,
    })) as { count: number; hasMore: boolean; nextOffset?: string };
    expect(page2).toMatchObject({ count: 1, hasMore: false });
    expect(page2.nextOffset).toBeUndefined();
    expect(urls).toEqual([
      `${BUGSNAG_API_URL}/projects/proj1/releases?per_page=10`,
      `${BUGSNAG_API_URL}/projects/proj1/releases?per_page=10&offset=cursor_page_2`,
    ]);
  });
});
