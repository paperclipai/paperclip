import { describe, expect, it } from "vitest";
import {
  getAppDefinitionForUrl,
  CONNECTABLE_APP_DEFINITIONS,
} from "./app-definitions.js";

describe("tool app gallery URL matching", () => {
  it("matches pasted links against gallery URL patterns", () => {
    expect(getAppDefinitionForUrl("https://mcp.zapier.com/api/mcp")?.slug).toBe("zapier");
    expect(getAppDefinitionForUrl("https://api.githubcopilot.com/mcp/")?.slug).toBe("github");
    expect(getAppDefinitionForUrl("https://github.com/paperclipai/paperclip/pull/1")?.slug).toBe("github");
    expect(getAppDefinitionForUrl("https://mcp.slack.com/mcp")?.slug).toBe("slack");
    expect(getAppDefinitionForUrl("https://app.slack.com/client/T123/C456")?.slug).toBe("slack");
    expect(getAppDefinitionForUrl("https://docs.google.com/spreadsheets/d/sheet_123/edit")?.slug).toBe("google-sheets");
    expect(getAppDefinitionForUrl("https://gmailmcp.googleapis.com/mcp/v1")?.slug).toBe("gmail");
    expect(getAppDefinitionForUrl("https://workspace.google.com/")?.slug).toBe("google-workspace");
    expect(getAppDefinitionForUrl("https://mcp.neon.tech/mcp")?.slug).toBe("neon");
    expect(getAppDefinitionForUrl("https://app.withgauge.com/mcp")?.slug).toBe("gauge");
    expect(getAppDefinitionForUrl("https://circleback.ai/api/mcp")?.slug).toBe("circleback");
    expect(getAppDefinitionForUrl("https://app.circleback.ai/api/mcp")?.slug).toBe("circleback");
    expect(getAppDefinitionForUrl("https://api.dittowords.com/v2/mcp")?.slug).toBe("ditto");
    expect(getAppDefinitionForUrl("https://www.superagent.sh/mcp")?.slug).toBe("superagent");
    expect(getAppDefinitionForUrl("https://mcp.buffer.com/mcp")?.slug).toBe("buffer");
    expect(getAppDefinitionForUrl("https://publish.buffer.com/settings/api")?.slug).toBe("buffer");
    expect(getAppDefinitionForUrl("https://mcp.dreamdata.io/mcp")?.slug).toBe("dreamdata");
    expect(getAppDefinitionForUrl("https://app.dreamdata.io/paperclip_ing/home")?.slug).toBe("dreamdata");
  });

  it("returns null for invalid or unknown links", () => {
    expect(getAppDefinitionForUrl("not a url")).toBeNull();
    expect(getAppDefinitionForUrl("https://example.com/mcp")).toBeNull();
    expect(getAppDefinitionForUrl("https://docs.googleapis.com/drive/v3/files")).toBeNull();
    expect(getAppDefinitionForUrl("https://teams.microsoft.com/l/channel/19%3Aabc")).toBeNull();
  });

  it("lists each reviewed Google Workspace MCP endpoint independently", () => {
    expect(CONNECTABLE_APP_DEFINITIONS.map((app) => app.slug)).toEqual(expect.arrayContaining([
      "gmail",
      "google-drive",
      "google-docs",
      "google-sheets",
      "google-slides",
      "google-calendar",
      "google-chat",
      "google-people",
      "google-workspace-search",
    ]));
    expect(getAppDefinitionForUrl("https://drivemcp.googleapis.com/mcp/v1")?.slug).toBe("google-drive");
  });

  it("offers only direct MCP for Composio", () => {
    const composio = CONNECTABLE_APP_DEFINITIONS.find((app) => app.slug === "composio");
    expect(composio?.methods).toEqual([
      expect.objectContaining({ key: "mcp", transport: "mcp_remote", ownershipModes: ["dcr", "customer"] }),
    ]);
  });

  it("keeps tool gallery entries reachable through at least one pattern", () => {
    for (const app of CONNECTABLE_APP_DEFINITIONS.filter((app) => app.methods.some((method) => method.purpose !== "channel" && method.purpose !== "ai"))) {
      const example = app.urlPatterns[0]?.replace("*", "example");
      expect(example, `${app.slug} has a pattern`).toBeTruthy();
      expect(getAppDefinitionForUrl(example!)?.slug).toBe(app.slug);
    }
  });

  it("uses Notebook's canonical endpoint without per-instance configuration", () => {
    const notebook = CONNECTABLE_APP_DEFINITIONS.find((app) => app.slug === "paperclip-notebook");
    expect(notebook?.availability?.available).toBe(true);
    expect(notebook?.methods[0]?.defaults?.serverUrl).toBe("https://notebook.paperclip.app/mcp");
    expect(getAppDefinitionForUrl("https://notebook.paperclip.app/p/page-id")?.slug).toBe("paperclip-notebook");
  });

  it("offers region and custom model connections without claiming arbitrary URLs", () => {
    for (const slug of ["bedrock", "responses-api", "messages-api", "chat-completions-api", "local"]) {
      const app = CONNECTABLE_APP_DEFINITIONS.find(app => app.slug === slug);
      expect(app?.methods.every(method => method.purpose === "ai")).toBe(true);
      expect(app?.urlPatterns).toEqual([]);
    }
    expect(getAppDefinitionForUrl("https://customer-gateway.example/v1")).toBeNull();
  });
});
