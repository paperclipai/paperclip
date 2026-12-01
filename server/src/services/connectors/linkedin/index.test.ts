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

  it("rejects missing credentials and maps 401/403 cleanly", async () => {
    const request = vi.fn(async () => jsonResponse({ message: "Unauthorized" }, 401));
    expect(() => linkedInClient({}, request)).toThrow(/Reconnect LinkedIn/);

    const client = linkedInClient({ Authorization: "Bearer expired-token" }, request);
    await expect(client.probe()).rejects.toMatchObject({
      status: 401,
      details: { code: "linkedin_auth_failed" },
    });
  });
});
