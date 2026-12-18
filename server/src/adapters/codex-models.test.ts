import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { models as codexFallbackModels } from "@paperclipai/adapter-codex-local";

vi.mock("../config-file.js", () => ({
  readConfigFile: () => null,
}));

import {
  listCodexCliModels,
  listCodexModels,
  refreshCodexModels,
  resetCodexModelsCacheForTests,
} from "./codex-models.js";

function writeCache(dir: string, payload: unknown): void {
  fs.writeFileSync(
    path.join(dir, "models_cache.json"),
    typeof payload === "string" ? payload : JSON.stringify(payload),
  );
}

function cacheEntry(overrides: Record<string, unknown>): Record<string, unknown> {
  return {
    slug: "gpt-test",
    display_name: "GPT Test",
    visibility: "list",
    ...overrides,
  };
}

describe("codex model discovery via the CLI models cache", () => {
  let tempHome: string;
  let tempPaperclipHome: string;
  const originalCodexHome = process.env.CODEX_HOME;
  const originalOpenAiKey = process.env.OPENAI_API_KEY;
  const originalPaperclipHome = process.env.PAPERCLIP_HOME;
  const originalPaperclipInstanceId = process.env.PAPERCLIP_INSTANCE_ID;

  function managedHome(...segments: string[]): string {
    const dir = path.join(tempPaperclipHome, "instances", "default", ...segments);
    fs.mkdirSync(dir, { recursive: true });
    return dir;
  }

  beforeEach(() => {
    tempHome = fs.mkdtempSync(path.join(os.tmpdir(), "paperclip-codex-models-"));
    tempPaperclipHome = fs.mkdtempSync(path.join(os.tmpdir(), "paperclip-codex-models-instance-"));
    process.env.CODEX_HOME = tempHome;
    process.env.PAPERCLIP_HOME = tempPaperclipHome;
    delete process.env.PAPERCLIP_INSTANCE_ID;
    delete process.env.OPENAI_API_KEY;
    resetCodexModelsCacheForTests();
  });

  afterEach(() => {
    fs.rmSync(tempHome, { recursive: true, force: true });
    fs.rmSync(tempPaperclipHome, { recursive: true, force: true });
    if (originalPaperclipHome === undefined) delete process.env.PAPERCLIP_HOME;
    else process.env.PAPERCLIP_HOME = originalPaperclipHome;
    if (originalPaperclipInstanceId === undefined) delete process.env.PAPERCLIP_INSTANCE_ID;
    else process.env.PAPERCLIP_INSTANCE_ID = originalPaperclipInstanceId;
    if (originalCodexHome === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = originalCodexHome;
    if (originalOpenAiKey === undefined) delete process.env.OPENAI_API_KEY;
    else process.env.OPENAI_API_KEY = originalOpenAiKey;
  });

  it("returns the static fallback in its original order when the cache file is missing", async () => {
    const models = await listCodexModels();
    expect(models).toEqual(codexFallbackModels);
  });

  it("lists cache entries with visibility list and keeps internal slugs out", async () => {
    writeCache(tempHome, {
      models: [
        cacheEntry({ slug: "gpt-5.5", display_name: "GPT-5.5" }),
        cacheEntry({ slug: "gpt-reserve", display_name: "GPT Reserve", visibility: "hide" }),
        cacheEntry({ slug: "codex-auto-review", visibility: null }),
      ],
    });

    const models = await listCodexModels();
    const ids = models.map((m) => m.id);

    expect(ids).toContain("gpt-5.5");
    expect(ids).not.toContain("gpt-reserve");
    expect(ids).not.toContain("codex-auto-review");
    // Static fallback ids still merge in.
    for (const fallback of codexFallbackModels) {
      expect(ids).toContain(fallback.id);
    }
    expect(models.find((m) => m.id === "gpt-5.5")?.label).toBe("GPT-5.5");
  });

  it("falls back to the slug when a cache entry has no display name", async () => {
    writeCache(tempHome, {
      models: [cacheEntry({ slug: "o3-mini", display_name: "" })],
    });

    const models = await listCodexModels();
    expect(models.find((m) => m.id === "o3-mini")?.label).toBe("o3-mini");
  });

  it("returns the static fallback in its original order when the cache file is malformed", async () => {
    writeCache(tempHome, "{not json");

    const models = await refreshCodexModels();
    expect(models).toEqual(codexFallbackModels);
  });

  it("returns the static fallback when the cache payload has no models array", async () => {
    writeCache(tempHome, { fetched_at: "2026-09-09T00:00:00Z" });

    const models = await listCodexModels();
    expect(models.length).toBe(codexFallbackModels.length);
  });

  it("ignores cache entries whose slug is missing or empty", async () => {
    writeCache(tempHome, {
      models: [
        cacheEntry({ slug: "", display_name: "Empty" }),
        { display_name: "No slug", visibility: "list" },
        cacheEntry({ slug: "gpt-5" }),
      ],
    });

    const models = await listCodexModels();
    const ids = models.map((m) => m.id);
    expect(ids).toContain("gpt-5");
    expect(ids).not.toContain("");
  });

  it("serves repeated listings from the TTL cache and refreshes on demand", async () => {
    writeCache(tempHome, { models: [cacheEntry({ slug: "gpt-5.5" })] });
    const first = await listCodexModels();
    expect(first.map((m) => m.id)).toContain("gpt-5.5");

    // Rewrite the file: an ordinary listing still serves the cached catalog,
    // while an explicit refresh re-reads the file.
    writeCache(tempHome, { models: [cacheEntry({ slug: "gpt-6-new" })] });
    const second = await listCodexModels();
    expect(second.map((m) => m.id)).toContain("gpt-5.5");
    expect(second.map((m) => m.id)).not.toContain("gpt-6-new");

    const refreshed = await refreshCodexModels();
    expect(refreshed.map((m) => m.id)).toContain("gpt-6-new");
  });

  it("reads the cache from a Paperclip-managed company runtime home when the shared home has none", async () => {
    writeCache(managedHome("companies", "company-1", "codex-home", "skill-runtimes", "agent-1", "digest-1"), {
      models: [cacheEntry({ slug: "gpt-managed", display_name: "GPT Managed" })],
    });

    const models = await listCodexCliModels({ companyId: "company-1" });
    expect(models.find((m) => m.id === "gpt-managed")?.label).toBe("GPT Managed");
  });

  it("reads the cache from a Paperclip-managed per-agent home", async () => {
    writeCache(managedHome("companies", "company-1", "agents", "agent-1", "codex-home"), {
      models: [cacheEntry({ slug: "gpt-agent-home" })],
    });

    const models = await listCodexCliModels({ companyId: "company-1" });
    expect(models.map((m) => m.id)).toContain("gpt-agent-home");
  });

  it("uses the most recently fetched cache across the shared and the company's managed homes", async () => {
    writeCache(tempHome, {
      fetched_at: "2026-01-01T00:00:00Z",
      models: [cacheEntry({ slug: "gpt-older" })],
    });
    writeCache(managedHome("companies", "company-1", "codex-home", "connector-runtimes", "agent-1", "digest-1"), {
      fetched_at: "2026-02-01T00:00:00Z",
      models: [cacheEntry({ slug: "gpt-newer" })],
    });
    writeCache(managedHome("companies", "company-1", "codex-home"), {
      fetched_at: "2025-12-01T00:00:00Z",
      models: [cacheEntry({ slug: "gpt-oldest" })],
    });

    const ids = (await listCodexCliModels({ companyId: "company-1" })).map((m) => m.id);
    expect(ids).toContain("gpt-newer");
    expect(ids).not.toContain("gpt-older");
    expect(ids).not.toContain("gpt-oldest");
  });

  it("skips a newer cache that lists nothing usable", async () => {
    writeCache(tempHome, {
      fetched_at: "2026-01-01T00:00:00Z",
      models: [cacheEntry({ slug: "gpt-usable" })],
    });
    writeCache(managedHome("companies", "company-1", "codex-home"), {
      fetched_at: "2026-02-01T00:00:00Z",
      models: [cacheEntry({ slug: "gpt-hidden", visibility: "hide" })],
    });

    const ids = (await listCodexCliModels({ companyId: "company-1" })).map((m) => m.id);
    expect(ids).toContain("gpt-usable");
    expect(ids).not.toContain("gpt-hidden");
  });

  it("reads only the requesting company's managed homes", async () => {
    writeCache(managedHome("companies", "company-2", "codex-home"), {
      fetched_at: "2999-01-01T00:00:00Z",
      models: [cacheEntry({ slug: "gpt-other-company" })],
    });

    expect((await listCodexCliModels({ companyId: "company-1" })).map((m) => m.id)).not.toContain("gpt-other-company");
    expect((await listCodexCliModels()).map((m) => m.id)).not.toContain("gpt-other-company");
    expect((await listCodexModels()).map((m) => m.id)).not.toContain("gpt-other-company");
  });

  it("ignores a company id that is not a single path segment", async () => {
    writeCache(managedHome("companies", "company-1", "codex-home"), {
      models: [cacheEntry({ slug: "gpt-traversal" })],
    });

    const ids = (await listCodexCliModels({ companyId: "../default/companies/company-1" })).map((m) => m.id);
    expect(ids).not.toContain("gpt-traversal");
  });

  it("ignores a managed cache that is a symlink", async () => {
    const elsewhere = fs.mkdtempSync(path.join(os.tmpdir(), "paperclip-codex-models-elsewhere-"));
    try {
      writeCache(elsewhere, { models: [cacheEntry({ slug: "gpt-symlinked" })] });
      const home = managedHome("companies", "company-1", "codex-home");
      fs.symlinkSync(path.join(elsewhere, "models_cache.json"), path.join(home, "models_cache.json"));

      const ids = (await listCodexCliModels({ companyId: "company-1" })).map((m) => m.id);
      expect(ids).not.toContain("gpt-symlinked");
    } finally {
      fs.rmSync(elsewhere, { recursive: true, force: true });
    }
  });

  it("ignores a managed runtime directory that is a symlink out of the company", async () => {
    writeCache(managedHome("companies", "company-2", "codex-home"), {
      models: [cacheEntry({ slug: "gpt-linked-dir" })],
    });
    const runtimes = managedHome("companies", "company-1", "codex-home", "skill-runtimes", "agent-1");
    fs.symlinkSync(
      path.join(tempPaperclipHome, "instances", "default", "companies", "company-2", "codex-home"),
      path.join(runtimes, "digest-1"),
    );

    const ids = (await listCodexCliModels({ companyId: "company-1" })).map((m) => m.id);
    expect(ids).not.toContain("gpt-linked-dir");
  });

  it.skipIf(process.platform === "win32")("does not block on a managed cache that is a FIFO", async () => {
    const home = managedHome("companies", "company-1", "codex-home");
    execFileSync("mkfifo", [path.join(home, "models_cache.json")]);

    const models = await listCodexCliModels({ companyId: "company-1" });
    expect(models).toEqual(codexFallbackModels);
  });

  it("ignores an oversized managed cache", async () => {
    const home = managedHome("companies", "company-1", "codex-home");
    const payload = JSON.stringify({ models: [cacheEntry({ slug: "gpt-oversized" })] });
    fs.writeFileSync(path.join(home, "models_cache.json"), payload + " ".repeat(9 * 1024 * 1024));

    const ids = (await listCodexCliModels({ companyId: "company-1" })).map((m) => m.id);
    expect(ids).not.toContain("gpt-oversized");
  });

  it("drops malformed slugs and shortens long labels", async () => {
    writeCache(managedHome("companies", "company-1", "codex-home"), {
      models: [
        cacheEntry({ slug: "gpt ok", display_name: "Space in slug" }),
        cacheEntry({ slug: "<script>", display_name: "Markup slug" }),
        cacheEntry({ slug: "gpt-long-label", display_name: "L".repeat(500) }),
      ],
    });

    const models = await listCodexCliModels({ companyId: "company-1" });
    expect(models.map((m) => m.id)).not.toContain("gpt ok");
    expect(models.map((m) => m.id)).not.toContain("<script>");
    expect(models.find((m) => m.id === "gpt-long-label")?.label).toHaveLength(120);
  });

  it("caches an empty lookup until the TTL ends or a refresh", async () => {
    expect(await listCodexCliModels({ companyId: "company-1" })).toEqual(codexFallbackModels);

    writeCache(managedHome("companies", "company-1", "codex-home"), {
      models: [cacheEntry({ slug: "gpt-appeared" })],
    });
    expect((await listCodexCliModels({ companyId: "company-1" })).map((m) => m.id)).not.toContain("gpt-appeared");
    expect((await listCodexCliModels({ companyId: "company-1", forceRefresh: true })).map((m) => m.id))
      .toContain("gpt-appeared");
  });

  it("reads at most eight catalog files, newest first", async () => {
    const openSpy = vi.spyOn(fs.promises, "open");
    for (let i = 1; i <= 12; i += 1) {
      const home = managedHome("companies", "company-1", "codex-home", "skill-runtimes", `agent-${i}`, "digest");
      writeCache(home, {
        fetched_at: new Date(Date.UTC(2026, 0, i)).toISOString(),
        models: [cacheEntry({ slug: `gpt-run-${i}` })],
      });
      const mtime = new Date(Date.UTC(2026, 0, i));
      fs.utimesSync(path.join(home, "models_cache.json"), mtime, mtime);
    }

    const ids = (await listCodexCliModels({ companyId: "company-1" })).map((m) => m.id);
    expect(ids).toContain("gpt-run-12");
    expect(ids).not.toContain("gpt-run-11");
    expect(openSpy.mock.calls.length).toBeLessThanOrEqual(8);
    openSpy.mockRestore();
  });

  it("shares one lookup between concurrent requests", async () => {
    writeCache(managedHome("companies", "company-1", "codex-home"), {
      models: [cacheEntry({ slug: "gpt-shared-lookup" })],
    });
    const openSpy = vi.spyOn(fs.promises, "open");

    const [first, second] = await Promise.all([
      listCodexCliModels({ companyId: "company-1" }),
      listCodexCliModels({ companyId: "company-1" }),
    ]);
    expect(first.map((m) => m.id)).toContain("gpt-shared-lookup");
    expect(second).toEqual(first);
    expect(openSpy).toHaveBeenCalledTimes(1);
    openSpy.mockRestore();
  });
});
