import { describe, expect, it } from "vitest";
import {
  DROPBOX_API_URL,
  DROPBOX_METHOD,
  DROPBOX_TOOLS,
  dropboxClient,
  dropboxRisk,
  isCurrentDropboxCatalogEntry,
  isDropboxConnection,
} from "./index.js";
import { descriptorHash, stableHash } from "../../tool-catalog-hash.js";

const VALID_TOKEN = "sl.test_dropbox_secret_token_value";
const AUTH_HEADERS = { Authorization: `Bearer ${VALID_TOKEN}` };

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

describe("dropbox REST connector", () => {
  it("matches only dropbox rest_api connections on the canonical base URL", () => {
    expect(isDropboxConnection({
      transport: "rest_api",
      config: { sourceTemplateKey: "dropbox", connectionMethodKey: DROPBOX_METHOD, url: DROPBOX_API_URL },
    })).toBe(true);
    expect(isDropboxConnection({
      transport: "rest_api",
      config: { sourceTemplateKey: "dropbox", connectionMethodKey: DROPBOX_METHOD, url: "https://evil.example/2" },
    })).toBe(false);
  });

  it("validates current catalog entry hashes", () => {
    const tool = DROPBOX_TOOLS[0]!;
    expect(isCurrentDropboxCatalogEntry({
      toolName: tool.name,
      versionHash: descriptorHash(tool, dropboxRisk(tool.name)),
      schemaHash: stableHash(tool.inputSchema),
      riskLevel: dropboxRisk(tool.name),
    })).toBe(true);
  });

  it("executes all 8 Dropbox tools including cursor pagination, content_hash, and token redaction", async () => {
    const calls: Array<{ url: string; body?: unknown }> = [];
    const client = dropboxClient(AUTH_HEADERS, async (url, init) => {
      const body = typeof init.body === "string" ? JSON.parse(init.body) : undefined;
      calls.push({ url, body });

      if (url.endsWith("/users/get_current_account")) {
        return jsonResponse({ account_id: "dbid:123", name: { display_name: `Dotta ${VALID_TOKEN}` }, email: "dotta@paperclip.ing" });
      }
      if (url.endsWith("/users/get_space_usage")) {
        return jsonResponse({ used: 1024, allocation: { ".tag": "individual", allocated: 2147483648 } });
      }
      if (url.endsWith("/files/list_folder")) {
        return jsonResponse({ entries: [{ ".tag": "folder", name: "Paperclip Sandbox", path_display: "/Paperclip Sandbox" }], has_more: true, cursor: "cur_page_2" });
      }
      if (url.endsWith("/files/list_folder/continue")) {
        return jsonResponse({ entries: [{ ".tag": "file", name: "doc.md", content_hash: "abc123hash" }], has_more: false, cursor: "cur_end" });
      }
      if (url.endsWith("/files/search_v2")) {
        return jsonResponse({ matches: [{ metadata: { metadata: { ".tag": "file", name: "spec.md", content_hash: "def456hash" } } }], has_more: true, cursor: "search_cur_2" });
      }
      if (url.endsWith("/files/search/continue_v2")) {
        return jsonResponse({ matches: [{ metadata: { metadata: { ".tag": "file", name: "spec2.md" } } }], has_more: false });
      }
      if (url.endsWith("/files/get_metadata")) {
        return jsonResponse({ ".tag": "file", name: "spec.md", path_display: "/spec.md", content_hash: "hash999" });
      }
      if (url.endsWith("/files/create_folder_v2")) {
        return jsonResponse({ metadata: { ".tag": "folder", name: "Notes", path_display: "/Paperclip Sandbox/Notes" } });
      }
      if (url.endsWith("/files/move_v2")) {
        return jsonResponse({ metadata: { ".tag": "file", name: "moved.md", path_display: "/Paperclip Sandbox/moved.md" } });
      }
      if (url.endsWith("/sharing/create_shared_link_with_settings")) {
        return jsonResponse({ url: "https://www.dropbox.com/s/test/spec.md?dl=0", name: "spec.md" });
      }
      return jsonResponse({}, 404);
    });

    const probe = await client.probe() as { account_id: string; name: { display_name: string } };
    expect(probe.account_id).toBe("dbid:123");
    expect(probe.name.display_name).not.toContain(VALID_TOKEN);

    expect((await client.invoke("dropbox_get_current_account", {}) as { account_id: string }).account_id).toBe("dbid:123");
    expect((await client.invoke("dropbox_get_space_usage", {}) as { used: number }).used).toBe(1024);

    const page1 = await client.invoke("dropbox_list_folder", { path: "" }) as { hasMore: boolean; cursor: string };
    expect(page1).toMatchObject({ hasMore: true, cursor: "cur_page_2" });
    const page2 = await client.invoke("dropbox_list_folder", { cursor: "cur_page_2" }) as { entries: Array<{ content_hash: string }>; hasMore: boolean };
    expect(page2.hasMore).toBe(false);
    expect(page2.entries[0]?.content_hash).toBe("abc123hash");

    const search1 = await client.invoke("dropbox_search_files", { query: "spec" }) as { cursor: string; matches: Array<{ content_hash: string }> };
    expect(search1.cursor).toBe("search_cur_2");
    expect(search1.matches[0]?.content_hash).toBe("def456hash");
    const search2 = await client.invoke("dropbox_search_files", { cursor: "search_cur_2" }) as { matches: Array<{ name: string }> };
    expect(search2.matches[0]?.name).toBe("spec2.md");

    const meta = await client.invoke("dropbox_get_metadata", { path: "/spec.md" }) as { content_hash: string };
    expect(meta.content_hash).toBe("hash999");

    const created = await client.invoke("dropbox_create_folder", { path: "/Paperclip Sandbox/Notes" }) as { name: string };
    expect(created.name).toBe("Notes");
    expect(calls.find(c => c.url.endsWith("/files/create_folder_v2"))?.body).toEqual({ path: "/Paperclip Sandbox/Notes", autorename: false });

    const moved = await client.invoke("dropbox_move_file", { fromPath: "/spec.md", toPath: "/Paperclip Sandbox/moved.md" }) as { name: string };
    expect(moved.name).toBe("moved.md");
    expect(calls.find(c => c.url.endsWith("/files/move_v2"))?.body).toEqual({ from_path: "/spec.md", to_path: "/Paperclip Sandbox/moved.md", autorename: false });

    const shared = await client.invoke("dropbox_create_shared_link", { path: "/spec.md", requestedVisibility: "public" }) as { url: string };
    expect(shared.url).toContain("dropbox.com");
  });

  it("rejects missing token and invalid arguments", async () => {
    expect(() => dropboxClient({}, async () => jsonResponse({}))).toThrow(/Reconnect Dropbox/);
    const client = dropboxClient(AUTH_HEADERS, async () => jsonResponse({}));
    await expect(client.invoke("dropbox_unknown", {})).rejects.toThrow(/not found/);
    await expect(client.invoke("dropbox_create_folder", { path: "no-leading-slash" })).rejects.toThrow(/Invalid Dropbox/);
    await expect(client.invoke("dropbox_search_files", {})).rejects.toThrow(/query or cursor/);
  });
});
