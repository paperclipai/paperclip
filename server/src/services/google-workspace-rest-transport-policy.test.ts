import { readFileSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { GOOGLE_WORKSPACE_TOOL_TRANSPORT } from "@paperclipai/shared";
import {
  GOOGLE_WORKSPACE_REST_TRANSPORT_BLOCKED_CODE, GOOGLE_WORKSPACE_REST_TRANSPORT_BLOCKED_MESSAGE,
  GOOGLE_WORKSPACE_REST_TRANSPORT_BUILD_ENABLED, googleWorkspaceRestTransportEnabled,
} from "./google-workspace-rest-transport-policy.js";

const SERVER_SRC = fileURLToPath(new URL("../", import.meta.url));

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return sourceFiles(full);
    return entry.isFile() && entry.name.endsWith(".ts") && !entry.name.endsWith(".test.ts") ? [full] : [];
  });
}

describe("the Google Workspace REST transport build policy", () => {
  it("fails closed by default: no runtime path selects paperclip_rest", () => {
    expect(GOOGLE_WORKSPACE_REST_TRANSPORT_BUILD_ENABLED).toBe(false);
    expect(googleWorkspaceRestTransportEnabled()).toBe(false);
    expect(GOOGLE_WORKSPACE_REST_TRANSPORT_BLOCKED_CODE).toBe("google_rest_transport_blocked");
    expect(GOOGLE_WORKSPACE_REST_TRANSPORT_BLOCKED_MESSAGE).toContain("Nothing was sent to Google");
  });

  it("ships every service on Google's MCP transport", () => {
    expect(Object.values(GOOGLE_WORKSPACE_TOOL_TRANSPORT)).toEqual(
      Object.values(GOOGLE_WORKSPACE_TOOL_TRANSPORT).map(() => "google_mcp"));
  });

  it("decides from a source constant alone: no environment variable, setting or file can enable it", () => {
    const policy = readFileSync(path.join(SERVER_SRC, "services/google-workspace-rest-transport-policy.ts"), "utf8");
    expect(policy).toContain("export const GOOGLE_WORKSPACE_REST_TRANSPORT_BUILD_ENABLED: boolean = false;");
    expect(policy).toContain("return GOOGLE_WORKSPACE_REST_TRANSPORT_BUILD_ENABLED === true;");
    // Nothing reads a runtime input: no env, no dynamic import, no file or database read.
    expect(policy).not.toMatch(/process\.env|import\.meta\.env|Deno\.env/);
    expect(policy).not.toMatch(/readFileSync|from\s|"require\(|import\(/);
  });

  it("gates every server file that names the REST transport", () => {
    const naming = sourceFiles(SERVER_SRC).filter((file) => readFileSync(file, "utf8").includes('"paperclip_rest"'));
    // The three runtime selection sites: catalog discovery, gateway dispatch and
    // the REST adapter. A new file that names the transport must consult the
    // policy in the same file, or this test fails until it does.
    expect(naming.map((file) => path.relative(SERVER_SRC, file)).sort()).toEqual([
      path.join("services", "google-workspace-rest-dispatch.ts"),
      path.join("services", "tool-access", "catalog", "discovery.ts"),
      path.join("services", "tool-gateway.ts"),
    ].sort());
    for (const file of naming) {
      expect(readFileSync(file, "utf8"), path.relative(SERVER_SRC, file))
        .toMatch(/googleWorkspaceRestTransportEnabled/);
    }
  });
});