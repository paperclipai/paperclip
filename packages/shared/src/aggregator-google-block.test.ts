import { describe, expect, it } from "vitest";
import composioCatalog from "./composio-search-catalog.json" with { type: "json" };
import arcadeCatalog from "./arcade-app-catalog.json" with { type: "json" };
import {
  GOOGLE_AGGREGATOR_TOOLKIT_BLOCKED_MESSAGE,
  GOOGLE_AGGREGATOR_TOOLKIT_BLOCKED_REASON_CODE,
  aggregatorConnectionSourceTemplateKey,
  aggregatorToolkitFromToolName,
  isAggregatorConnectionSource,
  isAggregatorGoogleCatalogTool,
  isAggregatorGoogleToolkit,
  isAggregatorGoogleToolkitIdentity,
  isAggregatorGoogleToolName,
} from "./aggregator-google-block.js";
import { aggregatorAppIdentity } from "./aggregator-app-catalog.js";

/** Google-owned identities both public catalogs are expected to carry. */
const REQUIRED_GOOGLE_TOOLKITS = [
  "gmail",
  "googlecalendar",
  "googlecontacts",
  "googledocs",
  "googledrive",
  "googleforms",
  "googlesheets",
  "googleslides",
  "googletasks",
];

const composioToolkits = (composioCatalog.toolkits as Array<[string, string]>).map(([toolkit]) => toolkit);
const arcadeToolkits = arcadeCatalog.apps.map(app => app.toolkit);

describe("aggregator Google block identity", () => {
  it("blocks every Google-owned toolkit in the Composio catalog", () => {
    const google = composioToolkits.filter(toolkit => isAggregatorGoogleToolkit(toolkit));
    expect(google.length).toBeGreaterThanOrEqual(REQUIRED_GOOGLE_TOOLKITS.length);
    for (const toolkit of google) {
      const identity = aggregatorAppIdentity(toolkit);
      expect(["google", "youtube", "firebase"].some(prefix => identity.startsWith(prefix)) || identity === "gmail").toBe(true);
    }
    // The remediation plan's required slugs are all present and blocked.
    for (const identity of REQUIRED_GOOGLE_TOOLKITS) {
      expect(composioToolkits.some(toolkit => aggregatorAppIdentity(toolkit) === identity)).toBe(true);
      expect(isAggregatorGoogleToolkit(identity)).toBe(true);
    }
    // The other Google-owned families in the catalog.
    for (const identity of ["youtube", "youtubetranscript", "firebase"]) {
      expect(composioToolkits.some(toolkit => aggregatorAppIdentity(toolkit) === identity)).toBe(true);
      expect(isAggregatorGoogleToolkit(identity)).toBe(true);
    }
  });

  it("blocks every Google-owned toolkit in the Arcade catalog", () => {
    const google = arcadeToolkits.filter(toolkit => isAggregatorGoogleToolkit(toolkit));
    expect(google).toContain("gmail");
    for (const toolkit of google) {
      expect(isAggregatorGoogleToolkitIdentity(aggregatorAppIdentity(toolkit))).toBe(true);
    }
  });

  it("keeps non-Google identities searchable", () => {
    for (const toolkit of ["github", "slack", "notion", "hubspot", "outlook", "jira", "linear", "airtable", "gong", "tavily", "exa", "firecrawl", "ashby", "pipedrive", "asana", "excel", "onedrive", "sharepoint"]) {
      expect(isAggregatorGoogleToolkit(toolkit)).toBe(false);
    }
    // Default-deny prefix, not an allowlist: an unseen Google app is blocked too.
    expect(isAggregatorGoogleToolkit("google_new_app_2027")).toBe(true);
    expect(isAggregatorGoogleToolkit("Google Workspace Admin")).toBe(true);
    expect(isAggregatorGoogleToolkitIdentity("googletranslate")).toBe(true);
    expect(isAggregatorGoogleToolkitIdentity("googledrive")).toBe(true);
    expect(isAggregatorGoogleToolkitIdentity("gmail")).toBe(true);
    expect(isAggregatorGoogleToolkitIdentity("youtube")).toBe(true);
    expect(isAggregatorGoogleToolkitIdentity("youtubetranscript")).toBe(true);
    expect(isAggregatorGoogleToolkitIdentity("firebase")).toBe(true);
    expect(isAggregatorGoogleToolkitIdentity("firebaseadmin")).toBe(true);
    expect(isAggregatorGoogleToolkitIdentity("groop")).toBe(false);
    expect(isAggregatorGoogleToolkitIdentity("groove")).toBe(false);
  });
});

describe("aggregator Google block tool names", () => {
  it.each([
    "GMAIL_SEND_EMAIL",
    "Gmail_SendEmail",
    "gmail.send_message",
    "GOOGLESHEETS_SPREADSHEET_GET_VALUES",
    "GOOGLETASKS_TASKLIST_GET",
    "GOOGLECALENDAR_EVENT_CREATE",
    "google-calendar_create-event",
    "YOUTUBE_UPLOAD",
    "gmail",
  ])("blocks %s", (toolName) => {
    expect(aggregatorToolkitFromToolName(toolName)).toBe(toolName.split(/[._:]/)[0]);
    expect(isAggregatorGoogleToolName(toolName)).toBe(true);
  });

  it.each([
    "COMPOSIO_SEARCH_TOOLS",
    "COMPOSIO_MANAGE_CONNECTIONS",
    "Github.GetRepository",
    "github_get_repository",
    "Notion.Search",
    "notion_search",
    "Slack.Chat.postMessage",
    "execute",
    "integrations",
    "discover_zapier_actions",
    "skills",
  ])("keeps %s", (toolName) => {
    expect(isAggregatorGoogleToolName(toolName)).toBe(false);
  });

  it("tolerates missing tool names", () => {
    expect(isAggregatorGoogleToolName(null)).toBe(false);
    expect(isAggregatorGoogleToolName(undefined)).toBe(false);
    expect(isAggregatorGoogleToolName("")).toBe(false);
    expect(isAggregatorGoogleToolkit(null)).toBe(false);
    expect(isAggregatorGoogleToolkit(undefined)).toBe(false);
  });
});

describe("aggregator Google block connections", () => {
  it("recognizes aggregator sources and native Google sources", () => {
    for (const provider of ["composio", "arcade", "executor", "zapier"]) {
      expect(isAggregatorConnectionSource(provider)).toBe(true);
    }
    for (const native of ["google-workspace", "google-workspace-closed-beta", "railway", "github", null, undefined]) {
      expect(isAggregatorConnectionSource(native)).toBe(false);
    }
  });

  it("coalesces the connection and application source identity", () => {
    expect(aggregatorConnectionSourceTemplateKey({ config: { sourceTemplateKey: "composio" } })).toBe("composio");
    expect(aggregatorConnectionSourceTemplateKey({ transportConfig: { sourceTemplateKey: "arcade" } })).toBe("arcade");
    expect(aggregatorConnectionSourceTemplateKey(null, { metadata: { sourceTemplateKey: "executor" } })).toBe("executor");
    expect(aggregatorConnectionSourceTemplateKey(null, { metadata: { source: "zapier" } })).toBe("zapier");
    expect(aggregatorConnectionSourceTemplateKey(null, null)).toBeNull();
  });

  it("denies Google toolkit tools on aggregator connections only", () => {
    const composio = { config: { sourceTemplateKey: "composio" } };
    const arcade = { config: { sourceTemplateKey: "arcade" } };
    const native = { config: { sourceTemplateKey: "google-workspace" } };
    expect(isAggregatorGoogleCatalogTool(composio, "GMAIL_SEND_EMAIL")).toBe(true);
    expect(isAggregatorGoogleCatalogTool(arcade, "Gmail_SendEmail")).toBe(true);
    expect(isAggregatorGoogleCatalogTool(arcade, "google-sheets_append")).toBe(true);
    // Native Google keeps working.
    expect(isAggregatorGoogleCatalogTool(native, "gmail_send_message")).toBe(false);
    expect(isAggregatorGoogleCatalogTool(native, "googlecalendar_event_create")).toBe(false);
    // Non-Google aggregator tools keep working.
    expect(isAggregatorGoogleCatalogTool(composio, "COMPOSIO_SEARCH_TOOLS")).toBe(false);
    expect(isAggregatorGoogleCatalogTool(composio, "GITHUB_GET_REPOSITORY")).toBe(false);
    expect(isAggregatorGoogleCatalogTool(arcade, "Github.GetRepository")).toBe(false);
    // Application metadata is a valid source, like the SQL coalesce.
    expect(isAggregatorGoogleCatalogTool({}, "GMAIL_SEND_EMAIL", { metadata: { sourceTemplateKey: "arcade" } })).toBe(true);
    expect(isAggregatorGoogleCatalogTool(undefined, "GMAIL_SEND_EMAIL")).toBe(false);
  });
});

describe("aggregator Google block error contract", () => {
  it("keeps a stable reason code for the runner error boundary", () => {
    expect(GOOGLE_AGGREGATOR_TOOLKIT_BLOCKED_REASON_CODE).toMatch(/^[a-z][a-z0-9_]*$/);
  });

  it("names the native route in the blocked message", () => {
    expect(GOOGLE_AGGREGATOR_TOOLKIT_BLOCKED_MESSAGE).toContain("Google apps");
    expect(GOOGLE_AGGREGATOR_TOOLKIT_BLOCKED_MESSAGE).toContain("aggregator");
    expect(GOOGLE_AGGREGATOR_TOOLKIT_BLOCKED_MESSAGE).toContain("Google Workspace");
  });
});