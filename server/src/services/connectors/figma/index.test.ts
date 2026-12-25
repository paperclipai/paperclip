import { describe, expect, it } from "vitest";
import {
  FIGMA_API_URL,
  FIGMA_METHOD,
  FIGMA_TOOLS,
  figmaClient,
  figmaRisk,
  isCurrentFigmaCatalogEntry,
  isFigmaConnection,
} from "./index.js";
import { descriptorHash, stableHash } from "../../tool-catalog-hash.js";
import { restConnectorFor } from "../rest-registry.js";

const VALID_TOKEN = "figd_test_secret_token_value";
const AUTH_HEADERS = { Authorization: `Bearer ${VALID_TOKEN}` };
const FILE_KEY = "xK8GKp7ZW5ynVaHf1uW428";

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

describe("figma REST connector", () => {
  it("matches only figma rest_api connections on the canonical base URL", () => {
    const conn = {
      transport: "rest_api",
      config: { sourceTemplateKey: "figma", connectionMethodKey: FIGMA_METHOD, url: FIGMA_API_URL },
    };
    expect(isFigmaConnection(conn)).toBe(true);
    expect(restConnectorFor(conn)?.sourceTemplateKey).toBe("figma");
    expect(isFigmaConnection({
      transport: "rest_api",
      config: { sourceTemplateKey: "figma", connectionMethodKey: FIGMA_METHOD, url: "https://evil.example/v1" },
    })).toBe(false);
  });

  it("validates current catalog entry hashes", () => {
    const tool = FIGMA_TOOLS[0]!;
    expect(isCurrentFigmaCatalogEntry({
      toolName: tool.name,
      versionHash: descriptorHash(tool, figmaRisk(tool.name)),
      schemaHash: stableHash(tool.inputSchema),
      riskLevel: figmaRisk(tool.name),
    })).toBe(true);
  });

  it("executes all 8 Figma tools with X-Figma-Token header, verified payloads, and token redaction", async () => {
    const calls: Array<{ url: string; method: string; xFigma?: string; auth?: string; body?: unknown }> = [];
    const client = figmaClient(AUTH_HEADERS, async (url, init) => {
      const headers = init.headers as Record<string, string>;
      const method = init.method ?? "GET";
      const body = typeof init.body === "string" ? JSON.parse(init.body) : undefined;
      calls.push({ url, method, xFigma: headers["X-Figma-Token"], auth: headers.Authorization, body });

      if (url.endsWith("/me")) {
        return jsonResponse({ id: "12345", handle: `Dotta ${VALID_TOKEN}`, email: "dotta@paperclip.ing" });
      }
      if (url.includes(`/files/${FILE_KEY}/nodes`)) {
        return jsonResponse({ name: "Paperclip Test File", version: "1", nodes: { "0:1": { document: { id: "0:1" } } } });
      }
      if (url.includes(`/files/${FILE_KEY}/comments`) && method === "GET") {
        return jsonResponse({ comments: [{ id: "c1", message: "Nice layout" }] });
      }
      if (url.includes(`/files/${FILE_KEY}/comments`) && method === "POST") {
        return jsonResponse({ id: "c2", message: body.message, file_key: FILE_KEY });
      }
      if (url.includes(`/files/${FILE_KEY}/versions`)) {
        return jsonResponse({ versions: [{ id: "v1", label: "Initial" }] });
      }
      if (url.includes(`/files/${FILE_KEY}?`)) {
        return jsonResponse({ name: "Paperclip Test File", version: "1", document: { id: "0:0", type: "DOCUMENT" } });
      }
      if (url.includes(`/images/${FILE_KEY}?`)) {
        return jsonResponse({ err: null, images: { "0:1": "https://figma-alpha-api.s3.us-west-2.amazonaws.com/img.png" } });
      }
      if (url.includes("/projects/42/files")) {
        return jsonResponse({ name: "Sandbox Project", files: [{ key: FILE_KEY, name: "Paperclip Test File" }] });
      }
      return jsonResponse({}, 404);
    });

    const probe = await client.probe() as Record<string, unknown>;
    expect(probe.id).toBe("12345");
    expect(String(probe.handle)).not.toContain(VALID_TOKEN);
    expect(calls[0]?.xFigma).toBe(VALID_TOKEN);
    expect(calls[0]?.auth).toBeUndefined();

    expect((await client.invoke("figma_get_me", {}) as { id: string }).id).toBe("12345");
    expect((await client.invoke("figma_get_file", { fileKey: FILE_KEY, depth: 2 }) as { name: string }).name).toBe("Paperclip Test File");
    expect((await client.invoke("figma_get_file_nodes", { fileKey: FILE_KEY, ids: ["0:1"] }) as { nodes: Record<string, unknown> }).nodes["0:1"]).toBeDefined();
    expect((await client.invoke("figma_get_file_comments", { fileKey: FILE_KEY }) as { comments: unknown[] }).comments).toHaveLength(1);

    const posted = await client.invoke("figma_post_comment", { fileKey: FILE_KEY, message: "Ship it", commentId: "1" }) as { id: string };
    expect(posted.id).toBe("c2");
    expect(calls.find(c => c.method === "POST")?.body).toEqual({ message: "Ship it", comment_id: "1" });

    expect((await client.invoke("figma_get_file_versions", { fileKey: FILE_KEY }) as { versions: unknown[] }).versions).toHaveLength(1);
    expect((await client.invoke("figma_get_images", { fileKey: FILE_KEY, ids: ["0:1"], format: "svg", scale: 2 }) as { images: Record<string, string> }).images["0:1"]).toContain("img.png");
    expect((await client.invoke("figma_get_project_files", { projectId: "42" }) as { files: unknown[] }).files).toHaveLength(1);
    expect(calls.map(c => `${c.method} ${c.url}`)).toEqual([
      "GET https://api.figma.com/v1/me",
      "GET https://api.figma.com/v1/me",
      `GET https://api.figma.com/v1/files/${FILE_KEY}?depth=2`,
      `GET https://api.figma.com/v1/files/${FILE_KEY}/nodes?ids=0%3A1`,
      `GET https://api.figma.com/v1/files/${FILE_KEY}/comments`,
      `POST https://api.figma.com/v1/files/${FILE_KEY}/comments`,
      `GET https://api.figma.com/v1/files/${FILE_KEY}/versions`,
      `GET https://api.figma.com/v1/images/${FILE_KEY}?ids=0%3A1&format=svg&scale=2`,
      "GET https://api.figma.com/v1/projects/42/files",
    ]);
  });

  it("rejects missing token and invalid arguments", async () => {
    expect(() => figmaClient({}, async () => jsonResponse({}))).toThrow(/Reconnect Figma/);
    const client = figmaClient(AUTH_HEADERS, async () => jsonResponse({}));
    await expect(client.invoke("figma_unknown", {})).rejects.toThrow(/not found/);
    await expect(client.invoke("figma_get_file", { fileKey: "bad/key" })).rejects.toThrow(/Invalid Figma/);
  });
});
