import { describe, expect, it, vi } from "vitest";
import {
  LINKEDIN_API_URL,
  LINKEDIN_API_VERSION,
  LINKEDIN_TOOLS,
  isCurrentLinkedInCatalogEntry,
  isLinkedInConnection,
  linkedInClient,
  linkedInRisk,
} from "./index.js";
import { restConnectorFor } from "../rest-registry.js";
import { descriptorHash, stableHash } from "../../tool-catalog-hash.js";

function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}) {
  return new Response(body === null ? null : JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", ...headers },
  });
}

describe("LinkedIn REST connector", () => {
  it("matches managed and customer OAuth LinkedIn connections and registers in rest-registry", () => {
    const managed = {
      transport: "rest_api",
      config: { sourceTemplateKey: "linkedin", connectionMethodKey: "managed", url: LINKEDIN_API_URL },
    };
    const customer = {
      transport: "rest_api",
      config: { sourceTemplateKey: "linkedin", connectionMethodKey: "oauth-own-app", url: `${LINKEDIN_API_URL}/` },
    };
    expect(isLinkedInConnection(managed)).toBe(true);
    expect(isLinkedInConnection(customer)).toBe(true);
    expect(restConnectorFor(managed)?.sourceTemplateKey).toBe("linkedin");
    expect(isLinkedInConnection({ transport: "mcp_remote", config: managed.config })).toBe(false);
    expect(isLinkedInConnection({ transport: "rest_api", config: { ...managed.config, url: "https://evil.example.com" } })).toBe(false);
  });

  it("classifies profile read as read and publish/delete as destructive with matching contract hashes", () => {
    expect(linkedInRisk("linkedin_get_profile")).toBe("read");
    expect(linkedInRisk("linkedin_create_post")).toBe("destructive");
    expect(linkedInRisk("linkedin_delete_post")).toBe("destructive");
    expect(linkedInRisk("unknown_tool")).toBe("destructive");

    for (const tool of LINKEDIN_TOOLS) {
      const risk = linkedInRisk(tool.name);
      expect(
        isCurrentLinkedInCatalogEntry({
          toolName: tool.name,
          versionHash: descriptorHash(tool, risk),
          schemaHash: stableHash(tool.inputSchema),
          riskLevel: risk,
        }),
      ).toBe(true);
    }
    expect(
      isCurrentLinkedInCatalogEntry({
        toolName: "linkedin_create_post",
        versionHash: "stale",
        schemaHash: "stale",
        riskLevel: "destructive",
      }),
    ).toBe(false);
  });

  it("probes and reads member profile from /v2/userinfo without leaking bearer token", async () => {
    const token = "li-secret-token-12345";
    const request = vi.fn(async (url: string, init: RequestInit) => {
      expect(url).toBe("https://api.linkedin.com/v2/userinfo");
      expect(init.method).toBe("GET");
      expect(init.redirect).toBe("error");
      return jsonResponse({
        sub: "abc_123",
        name: `Jane Doe ${token}`,
        given_name: "Jane",
        family_name: "Doe",
        email: "jane@example.com",
      });
    });

    const client = linkedInClient({ Authorization: `Bearer ${token}` }, request);
    const probeResult = await client.probe();
    expect(probeResult).toEqual({
      personUrn: "urn:li:person:abc_123",
      name: "Jane Doe [REDACTED]",
    });

    const profile = await client.invoke("linkedin_get_profile", {});
    expect(profile).toMatchObject({
      sub: "abc_123",
      personUrn: "urn:li:person:abc_123",
      name: "Jane Doe [REDACTED]",
      email: "jane@example.com",
    });
  });

  it("publishes a personal post with server-derived author URN and required Rest.li headers", async () => {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const request = vi.fn(async (url: string, init: RequestInit) => {
      calls.push({ url, init });
      if (url.endsWith("/v2/userinfo")) {
        return jsonResponse({ sub: "member42", name: "Alex" });
      }
      if (url.endsWith("/rest/posts")) {
        return new Response(null, { status: 201, headers: { "x-restli-id": "urn:li:share:999888" } });
      }
      throw new Error(`Unexpected URL: ${url}`);
    });

    const client = linkedInClient({ Authorization: "Bearer tok-xyz" }, request);
    const result = await client.invoke("linkedin_create_post", {
      text: "Hello LinkedIn from Paperclip!",
      visibility: "CONNECTIONS",
      article: {
        source: "https://paperclip.ing/blog/launch",
        title: "Paperclip Launch",
        description: "Announcement",
      },
    });

    expect(result).toEqual({
      created: true,
      author: "urn:li:person:member42",
      visibility: "CONNECTIONS",
      postUrn: "urn:li:share:999888",
    });
    expect(calls).toHaveLength(2);
    const postCall = calls[1]!;
    expect(postCall.init.method).toBe("POST");
    expect((postCall.init.headers as Record<string, string>)["X-Restli-Protocol-Version"]).toBe("2.0.0");
    expect((postCall.init.headers as Record<string, string>)["LinkedIn-Version"]).toBe(LINKEDIN_API_VERSION);
    const parsedBody = JSON.parse(String(postCall.init.body));
    expect(parsedBody.author).toBe("urn:li:person:member42");
    expect(parsedBody.commentary).toBe("Hello LinkedIn from Paperclip!");
    expect(parsedBody.visibility).toBe("CONNECTIONS");
    expect(parsedBody.content.article.source).toBe("https://paperclip.ing/blog/launch");
  });

  it("deletes a personal post by URL-encoded URN and rejects path traversal or unknown keys", async () => {
    const request = vi.fn(async (url: string, init: RequestInit) => {
      expect(url).toBe("https://api.linkedin.com/rest/posts/urn%3Ali%3AugcPost%3A123456");
      expect(init.method).toBe("DELETE");
      return new Response(null, { status: 204 });
    });

    const client = linkedInClient({ Authorization: "Bearer tok-xyz" }, request);
    await expect(client.invoke("linkedin_delete_post", { postUrn: "urn:li:ugcPost:123456" })).resolves.toEqual({
      deleted: true,
      postUrn: "urn:li:ugcPost:123456",
    });

    await expect(
      client.invoke("linkedin_delete_post", { postUrn: "urn:li:share:123/../other" }),
    ).rejects.toMatchObject({ status: 422, details: { code: "linkedin_invalid_arguments" } });

    await expect(
      client.invoke("linkedin_create_post", { text: "hi", author: "urn:li:person:spoofed" }),
    ).rejects.toMatchObject({ status: 422, details: { code: "linkedin_invalid_arguments" } });

    await expect(
      client.invoke("linkedin_create_post", {
        text: "hi",
        article: { source: "http://insecure.example.com", title: "Bad" },
      }),
    ).rejects.toMatchObject({ status: 422, details: { code: "linkedin_invalid_arguments" } });
  });

  it("rejects missing credentials and maps 401, 403, 404, and 429 cleanly", async () => {
    expect(() => linkedInClient({}, vi.fn())).toThrow(/Reconnect LinkedIn/);

    for (const [status, code, fragment] of [
      [401, "linkedin_auth_failed", /60 days/],
      [403, "linkedin_auth_failed", /Sign In with LinkedIn/],
      [404, "linkedin_request_failed", /could not find/],
      [429, "linkedin_request_failed", /rate limited/],
    ] as const) {
      const cancel = vi.fn(async () => {});
      const request = vi.fn(async () => ({
        ok: false,
        status,
        headers: new Headers(),
        body: { cancel } as unknown as ReadableStream<Uint8Array>,
      }) as unknown as Response);
      const client = linkedInClient({ Authorization: "Bearer tok-status" }, request);
      await expect(client.probe()).rejects.toMatchObject({
        status,
        details: { code },
        message: expect.stringMatching(fragment),
      });
      expect(cancel).toHaveBeenCalledTimes(1);
    }
  });

  it("reports uncertain outcome on 5xx, stalled deadline, and interrupted write responses without retrying", async () => {
    // 1. POST /rest/posts returns 500 -> linkedin_outcome_unknown, 1 POST attempt
    let postAttempts = 0;
    const request500 = vi.fn(async (url: string) => {
      if (url.endsWith("/v2/userinfo")) return jsonResponse({ sub: "member42", name: "Alex" });
      postAttempts++;
      return jsonResponse({ message: "Internal error" }, 500);
    });
    const client500 = linkedInClient({ Authorization: "Bearer tok-500" }, request500);
    await expect(client500.invoke("linkedin_create_post", { text: "Hello" })).rejects.toMatchObject({
      status: 502,
      details: { code: "linkedin_outcome_unknown" },
      message: expect.stringMatching(/inspect LinkedIn before retrying/),
    });
    expect(postAttempts).toBe(1);

    // 2. DELETE /rest/posts/{urn} returns 500 -> linkedin_outcome_unknown, 1 DELETE attempt
    let deleteAttempts = 0;
    const requestDel500 = vi.fn(async () => {
      deleteAttempts++;
      return jsonResponse({ message: "Internal error" }, 500);
    });
    const clientDel500 = linkedInClient({ Authorization: "Bearer tok-del500" }, requestDel500);
    await expect(
      clientDel500.invoke("linkedin_delete_post", { postUrn: "urn:li:share:12345" }),
    ).rejects.toMatchObject({
      status: 502,
      details: { code: "linkedin_outcome_unknown" },
      message: expect.stringMatching(/inspect LinkedIn before retrying/),
    });
    expect(deleteAttempts).toBe(1);

    // 3. Stalled POST hits deadline -> 504 linkedin_deadline_exceeded, 1 POST attempt
    let stalledAttempts = 0;
    const requestStalled = vi.fn(async (url: string) => {
      if (url.endsWith("/v2/userinfo")) return jsonResponse({ sub: "member42", name: "Alex" });
      stalledAttempts++;
      return new Promise<Response>(() => {});
    });
    const controller = new AbortController();
    const clientStalled = linkedInClient(
      { Authorization: "Bearer tok-stall" },
      requestStalled,
      controller.signal,
      Date.now() + 25,
    );
    await expect(clientStalled.invoke("linkedin_create_post", { text: "Hello" })).rejects.toMatchObject({
      status: 504,
      details: { code: "linkedin_deadline_exceeded" },
      message: expect.stringMatching(/inspect LinkedIn before retrying/),
    });
    expect(stalledAttempts).toBe(1);

    // 4. Interrupted response stream after POST -> 502 linkedin_outcome_unknown & reader cancelled
    const cancel = vi.fn(async () => {});
    const requestInterrupted = vi.fn(async (url: string) => {
      if (url.endsWith("/v2/userinfo")) return jsonResponse({ sub: "member42", name: "Alex" });
      return {
        ok: true,
        status: 201,
        headers: new Headers(),
        body: {
          getReader: () => ({
            read: async () => {
              throw new Error("socket reset");
            },
            cancel,
          }),
        } as unknown as ReadableStream<Uint8Array>,
      } as unknown as Response;
    });
    const clientInterrupted = linkedInClient({ Authorization: "Bearer tok-int" }, requestInterrupted);
    await expect(clientInterrupted.invoke("linkedin_create_post", { text: "Hello" })).rejects.toMatchObject({
      status: 502,
      details: { code: "linkedin_outcome_unknown" },
    });
    expect(cancel).toHaveBeenCalledTimes(1);

    // 5. Oversized response (> 2 MiB) -> 502 linkedin_output_limit & reader cancelled
    const oversizeCancel = vi.fn(async () => {});
    const bigChunk = new Uint8Array(2 * 1024 * 1024 + 16);
    const requestOversize = vi.fn(async () => ({
      ok: true,
      status: 200,
      headers: new Headers(),
      body: {
        getReader: () => ({
          read: async () => ({ done: false, value: bigChunk }),
          cancel: oversizeCancel,
        }),
      } as unknown as ReadableStream<Uint8Array>,
    }) as unknown as Response);
    const clientOversize = linkedInClient({ Authorization: "Bearer tok-big" }, requestOversize);
    await expect(clientOversize.probe()).rejects.toMatchObject({
      status: 502,
      details: { code: "linkedin_output_limit" },
    });
    expect(oversizeCancel).toHaveBeenCalledTimes(1);

    // 6. POST and DELETE returning 408 -> 502 linkedin_outcome_unknown, 1 write attempt each
    let post408Attempts = 0;
    const requestPost408 = vi.fn(async (url: string) => {
      if (url.endsWith("/v2/userinfo")) return jsonResponse({ sub: "member42", name: "Alex" });
      post408Attempts++;
      return new Response("Request Timeout", { status: 408 });
    });
    await expect(
      linkedInClient({ Authorization: "Bearer tok-408" }, requestPost408).invoke("linkedin_create_post", {
        text: "Hello",
      }),
    ).rejects.toMatchObject({
      status: 502,
      details: { code: "linkedin_outcome_unknown" },
      message: expect.stringMatching(/inspect LinkedIn before retrying/),
    });
    expect(post408Attempts).toBe(1);

    let delete408Attempts = 0;
    const requestDel408 = vi.fn(async () => {
      delete408Attempts++;
      return new Response("Request Timeout", { status: 408 });
    });
    await expect(
      linkedInClient({ Authorization: "Bearer tok-del408" }, requestDel408).invoke("linkedin_delete_post", {
        postUrn: "urn:li:share:12345",
      }),
    ).rejects.toMatchObject({
      status: 502,
      details: { code: "linkedin_outcome_unknown" },
      message: expect.stringMatching(/inspect LinkedIn before retrying/),
    });
    expect(delete408Attempts).toBe(1);

    // 7. Successful 2xx write with unparseable JSON body -> 502 linkedin_outcome_unknown (reads still fail as linkedin_invalid_response)
    let postBadJsonAttempts = 0;
    const requestPostBadJson = vi.fn(async (url: string) => {
      if (url.endsWith("/v2/userinfo")) return jsonResponse({ sub: "member42", name: "Alex" });
      postBadJsonAttempts++;
      return new Response("not-valid-json", { status: 201, headers: { "Content-Type": "application/json" } });
    });
    await expect(
      linkedInClient({ Authorization: "Bearer tok-badjson" }, requestPostBadJson).invoke("linkedin_create_post", {
        text: "Hello",
      }),
    ).rejects.toMatchObject({
      status: 502,
      details: { code: "linkedin_outcome_unknown" },
      message: expect.stringMatching(/inspect LinkedIn before retrying/i),
    });
    expect(postBadJsonAttempts).toBe(1);

    let deleteBadJsonAttempts = 0;
    const requestDelBadJson = vi.fn(async () => {
      deleteBadJsonAttempts++;
      return new Response("not-valid-json", { status: 200, headers: { "Content-Type": "application/json" } });
    });
    await expect(
      linkedInClient({ Authorization: "Bearer tok-delbadjson" }, requestDelBadJson).invoke("linkedin_delete_post", {
        postUrn: "urn:li:share:12345",
      }),
    ).rejects.toMatchObject({
      status: 502,
      details: { code: "linkedin_outcome_unknown" },
      message: expect.stringMatching(/inspect LinkedIn before retrying/i),
    });
    expect(deleteBadJsonAttempts).toBe(1);

    const requestReadBadJson = vi.fn(async () => new Response("not-valid-json", { status: 200 }));
    await expect(
      linkedInClient({ Authorization: "Bearer tok-readbadjson" }, requestReadBadJson).probe(),
    ).rejects.toMatchObject({
      status: 502,
      details: { code: "linkedin_invalid_response" },
    });
  });
});
