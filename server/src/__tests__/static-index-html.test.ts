import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import express from "express";
import request from "supertest";
import { afterEach, describe, expect, it, vi } from "vitest";
import { readBrandedStaticIndexHtml } from "../static-index-html.js";

describe("static SPA fallback HTML", () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    vi.unstubAllEnvs();
    for (const dir of tempDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("ignores retired snippet settings in managed and self-hosted static HTML", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "paperclip-cloud-html-"));
    tempDirs.push(dir);
    fs.writeFileSync(path.join(dir, "index.html"), "<html><body>App</body></html>");
    vi.stubEnv("PAPERCLIP_CLOUD_UI_SNIPPET", '<script src="https://example.com/chat.js"></script>');
    vi.stubEnv("PAPERCLIP_CLOUD_UI_SNIPPET_B64", Buffer.from('<script src="https://example.com/legacy.js"></script>').toString("base64"));
    vi.stubEnv("PAPERCLIP_CLOUD_TENANT_SERVER_TOKEN", undefined);
    vi.stubEnv("PAPERCLIP_MANAGED_CONFIG", undefined);
    expect(readBrandedStaticIndexHtml(dir)).not.toContain("chat.js");
    vi.stubEnv("PAPERCLIP_MANAGED_CONFIG", "{}");
    expect(readBrandedStaticIndexHtml(dir)).not.toContain("chat.js");
    vi.stubEnv("PAPERCLIP_CLOUD_UI_SNIPPET", undefined);
    expect(readBrandedStaticIndexHtml(dir)).not.toContain("legacy.js");
  });

  it("serves the current index.html instead of reusing stale asset hashes", async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "paperclip-static-index-"));
    tempDirs.push(tempDir);
    const indexPath = path.join(tempDir, "index.html");
    const app = express();
    app.get(/.*/, (_req, res) => {
      res
        .status(200)
        .set("Content-Type", "text/html")
        .set("Cache-Control", "no-cache")
        .end(readBrandedStaticIndexHtml(tempDir));
    });

    fs.writeFileSync(
      indexPath,
      '<html><body><script type="module" src="/assets/index-old.js"></script></body></html>',
      "utf8",
    );
    await expect(request(app).get("/PAP/issues/PAP-9939")).resolves.toMatchObject({
      text: expect.stringContaining("/assets/index-old.js"),
    });

    fs.writeFileSync(
      indexPath,
      '<html><body><script type="module" src="/assets/index-new.js"></script></body></html>',
      "utf8",
    );
    const res = await request(app).get("/PAP/issues/PAP-9939");
    expect(res.text).toContain("/assets/index-new.js");
    expect(res.text).not.toContain("/assets/index-old.js");
  });
  it("serves assets and the published base path under a reverse-proxy subpath", async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "paperclip-base-path-"));
    tempDirs.push(tempDir);
    fs.writeFileSync(
      path.join(tempDir, "index.html"),
      [
        "<html><head>",
        "<!-- PAPERCLIP_BASE_PATH_START -->",
        "<!-- PAPERCLIP_BASE_PATH_END -->",
        '<link rel="icon" href="/favicon.ico" />',
        '<script type="module" src="/assets/index.js"></script>',
        "</head><body></body></html>",
      ].join("\n"),
      "utf8",
    );
    vi.stubEnv("PAPERCLIP_BASE_PATH", "/_paperclip");

    const app = express();
    app.use("/_paperclip", (_req, res) => {
      res.status(200).set("Content-Type", "text/html").end(readBrandedStaticIndexHtml(tempDir));
    });

    const res = await request(app).get("/_paperclip/MOB/issues/MOB-9");

    expect(res.status).toBe(200);
    expect(res.text).toContain('src="/_paperclip/assets/index.js"');
    expect(res.text).toContain('href="/_paperclip/favicon.ico"');
    expect(res.text).toContain('<meta name="paperclip-base-path" content="/_paperclip" />');
  });

  it("leaves the document at the site root when no base path is configured", async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "paperclip-base-path-root-"));
    tempDirs.push(tempDir);
    fs.writeFileSync(
      path.join(tempDir, "index.html"),
      '<html><head><script type="module" src="/assets/index.js"></script></head><body></body></html>',
      "utf8",
    );
    vi.stubEnv("PAPERCLIP_BASE_PATH", undefined);

    expect(readBrandedStaticIndexHtml(tempDir)).toContain('src="/assets/index.js"');
    expect(readBrandedStaticIndexHtml(tempDir)).not.toContain("paperclip-base-path");
  });
});
