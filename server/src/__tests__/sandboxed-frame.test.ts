import { createHash } from "node:crypto";
import express from "express";
import request from "supertest";
import { describe, expect, it } from "vitest";
import { ADAPTER_PARSER_WORKER_BOOTSTRAP, ADAPTER_PARSER_WORKER_PATH } from "@paperclipai/shared/adapter-parser-worker";
import { ANNOUNCEMENT_ANIMATION_CSP, buildMcpAppCsp, normalizeSandboxedFramePolicy, sandboxedFrameUrl } from "@paperclipai/shared";
import { SANDBOXED_FRAME_BOOTSTRAP, sandboxedFrameHostPolicy, sandboxedFrameRoutes } from "../routes/sandboxed-frame.js";

const bootstrapHash = `'sha256-${createHash("sha256").update(SANDBOXED_FRAME_BOOTSTRAP, "utf8").digest("base64")}'`;
const app = express().use(sandboxedFrameRoutes());

describe("sandboxed frame host", () => {
  it("serves the host with the document's own policy, sandboxed and embeddable only by the board", async () => {
    const policy = "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:";
    const response = await request(app).get(sandboxedFrameUrl(policy));
    expect(response.status).toBe(200);
    expect(response.headers["content-type"]).toContain("text/html");
    expect(response.headers["content-security-policy"]).toBe(`sandbox allow-scripts; ${policy}; frame-ancestors 'self'`);
    expect(response.headers["x-content-type-options"]).toBe("nosniff");
    expect(response.text).toContain(`<script>${SANDBOXED_FRAME_BOOTSTRAP}</script>`);
  });

  it("admits only the bootstrap by hash when the document runs no inline scripts", () => {
    expect(sandboxedFrameHostPolicy(ANNOUNCEMENT_ANIMATION_CSP)).toBe(
      `sandbox allow-scripts; ${ANNOUNCEMENT_ANIMATION_CSP}; script-src ${bootstrapHash}; frame-ancestors 'self'`,
    );
    expect(sandboxedFrameHostPolicy("default-src 'none'; script-src 'none'")).toBe(
      `sandbox allow-scripts; default-src 'none'; script-src ${bootstrapHash}; frame-ancestors 'self'`,
    );
  });

  it("accepts the policies the board builds for MCP views", async () => {
    const policy = buildMcpAppCsp({ resourceDomains: ["https://cdn.example.com"], connectDomains: ["https://*.api.example.com"] });
    expect(normalizeSandboxedFramePolicy(policy)).toBe(policy);
    expect((await request(app).get(sandboxedFrameUrl(policy))).status).toBe(200);
  });

  it("refuses policies that could widen the sandbox, pick embedders, or inject headers", async () => {
    for (const policy of [
      "",
      "frame-ancestors *",
      "sandbox allow-same-origin",
      "default-src 'none'; report-uri https://evil.example",
      "script-src 'unsafe-eval'",
      "script-src http://insecure.example",
      "script-src *",
      "script-src https:",
      "default-src 'none'\r\nSet-Cookie: x=1",
      "default-src 'none'; default-src 'self'",
      `default-src ${"https://a.example ".repeat(500)}`,
    ]) {
      expect(normalizeSandboxedFramePolicy(policy), policy).toBeNull();
      expect((await request(app).get(sandboxedFrameUrl(policy))).status, policy).toBe(400);
    }
    expect((await request(app).get("/_paperclip/sandboxed-frame")).status).toBe(400);
  });

  it("serves the adapter parser Worker under its own policy: evaluation only, no loads or network", async () => {
    const response = await request(app).get(ADAPTER_PARSER_WORKER_PATH);
    expect(response.status).toBe(200);
    expect(response.headers["content-type"]).toContain("text/javascript");
    expect(response.headers["content-security-policy"]).toBe("default-src 'none'; script-src 'unsafe-eval'");
    expect(response.text).toBe(ADAPTER_PARSER_WORKER_BOOTSTRAP);
  });
});
