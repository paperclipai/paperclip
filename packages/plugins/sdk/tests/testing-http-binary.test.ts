import { afterEach, describe, expect, it, vi } from "vitest";
import { createTestHarness } from "../src/testing.js";
import type { PaperclipPluginManifestV1 } from "../src/types.js";

const manifest = {
  id: "fixture.http",
  apiVersion: 1,
  version: "1.0.0",
  displayName: "HTTP",
  description: "Fixture",
  author: "Tests",
  categories: ["automation"],
  capabilities: ["http.outbound"],
  entrypoints: {},
} as PaperclipPluginManifestV1;

describe("createTestHarness http.fetch response body", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("returns binary bytes the way the host wire carries them", async () => {
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0xff]);
    vi.stubGlobal("fetch", vi.fn(async () => new Response(png, {
      status: 200,
      headers: { "content-type": "image/png" },
    })));
    const harness = createTestHarness({ manifest });
    const response = await harness.ctx.http.fetch("https://example.test/image.png");
    const bytes = Buffer.from(await response.arrayBuffer());
    expect(bytes.equals(png)).toBe(true);
    expect(response.headers.get("content-type")).toBe("image/png");
  });

  it("keeps text replies as text", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response('{"ok":true}', {
      status: 200,
      headers: { "content-type": "application/json" },
    })));
    const harness = createTestHarness({ manifest });
    const response = await harness.ctx.http.fetch("https://example.test/data.json");
    expect(await response.text()).toBe('{"ok":true}');
  });
});
