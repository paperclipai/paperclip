// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { JsonSchemaForm, migrateDeprecatedValues, validateJsonSchemaForm, type JsonSchemaNode } from "./JsonSchemaForm";
import { renderSummary, resolveSuggestions } from "./json-schema-form-extensions";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
if (typeof Element !== "undefined" && !Element.prototype.scrollIntoView) {
  Element.prototype.scrollIntoView = () => {};
}
// eslint-disable-next-line @typescript-eslint/no-explicit-any
(globalThis as any).ResizeObserver = (globalThis as any).ResizeObserver ?? class { observe() {} unobserve() {} disconnect() {} };

const AGENTS = [
  { id: "agent-dev", name: "Developer", urlKey: "developer", role: "engineer", status: "idle" },
  { id: "agent-cto", name: "CTO", urlKey: "cto", role: "cto", status: "idle" },
  { id: "agent-qa", name: "QA", urlKey: "qa", role: "qa", status: "idle" },
];
const PROJECTS = [{ id: "proj-1", name: "Controle Online", archivedAt: null }];
const GOALS = [{ id: "goal-1", title: "Ship v2", level: "company" }];

vi.mock("../api/agents", () => ({ agentsApi: { list: () => Promise.resolve(AGENTS) } }));
vi.mock("../api/projects", () => ({ projectsApi: { list: () => Promise.resolve(PROJECTS) } }));
vi.mock("../api/goals", () => ({ goalsApi: { list: () => Promise.resolve(GOALS) } }));
vi.mock("../api/tools", () => ({ toolsApi: { listConnections: () => Promise.resolve({ connections: [{ id: "conn-1", name: "GitHub", uid: "github", applicationId: "app" }] }) } }));
vi.mock("../context/CompanyContext", () => ({ useCompany: () => ({ selectedCompanyId: "co-1" }) }));
vi.mock("./SecretBindingPicker", () => ({ SecretBindingPicker: () => null }));


describe("JsonSchemaForm Paperclip extensions", () => {
  let container: HTMLDivElement;
  let root: Root | null = null;

  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
  });

  afterEach(async () => {
    if (root) await act(async () => root!.unmount());
    root = null;
    container.remove();
    document.body.innerHTML = "";
  });

  async function render(schema: JsonSchemaNode, values: Record<string, unknown>, onChange = vi.fn(), errors: Record<string, string> = {}) {
    root = createRoot(container);
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    await act(async () => {
      root!.render(
        <QueryClientProvider client={client}>
          <JsonSchemaForm schema={schema} values={values} onChange={onChange} errors={errors} />
        </QueryClientProvider>,
      );
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }

  const labels = () => Array.from(container.querySelectorAll("label")).map((l) => l.textContent?.replaceAll("*", "").trim());
  const text = () => container.textContent ?? "";

  const schema: JsonSchemaNode = {
    type: "object",
    "x-paperclip-sections": [
      { id: "conn", title: "Connection" },
      { id: "adv", title: "Advanced", collapsed: true },
    ],
    "x-paperclip-summary": [
      "Delivered by {routing.deliveryAgent|agent|or:Developer}",
      "{routing.rules|count} rules",
      { text: "off", when: { field: "enabled", equals: false } },
    ],
    properties: {
      enabled: { type: "boolean", title: "Enabled", default: true, "x-paperclip-section": "conn" },
      authMode: { type: "string", title: "Authentication", enum: ["token", "connection"], default: "token", "x-paperclip-section": "conn" },
      token: { type: "string", title: "Token", "x-paperclip-section": "conn", "x-paperclip-show-when": { field: "authMode", equals: "token" } },
      connectionId: {
        type: "string",
        title: "Connection",
        "x-paperclip-widget": "connection-picker",
        "x-paperclip-section": "conn",
        "x-paperclip-show-when": { field: "authMode", equals: "connection" },
      },
      required: { type: "string", title: "Hidden required", "x-paperclip-show-when": { field: "authMode", equals: "connection" } },
      tuning: { type: "number", title: "Tuning", "x-paperclip-section": "adv" },
      projectId: { type: "string", title: "Paperclip project", "x-paperclip-widget": "project-picker" },
      routing: {
        type: "object",
        title: "Routing",
        "x-paperclip-flat": true,
        properties: {
          deliveryAgent: { type: "string", format: "agent-ref", title: "Delivery agent" },
          defaultAgentId: { type: "string", title: "Default agent ID", "x-paperclip-deprecated": { replacedBy: "deliveryAgent" } },
          triageAgentId: { type: "string", title: "Triage agent ID", "x-paperclip-deprecated": true },
          rules: {
            type: "array",
            title: "Rules",
            "x-paperclip-item-title": "{kind} = {match} → {agentId|agent}",
            items: {
              type: "object",
              "x-paperclip-layout": "row",
              properties: {
                kind: { type: "string", title: "Type", enum: ["state", "label"] },
                match: {
                  type: "string",
                  title: "Value",
                  description: "Long repeated help",
                  "x-paperclip-suggestions": { byField: "kind", cases: { state: { values: ["open", "closed"] }, label: { fromFields: ["/labels"] } } },
                },
                agentId: { type: "string", title: "Agent", "x-paperclip-widget": "agent-picker" },
              },
            },
          },
        },
      },
      labels: { type: "array", items: { type: "string" } },
    },
    required: ["required"],
  };

  it("groups fields into sections, keeps collapsed ones closed, and shows fields only when their condition holds", async () => {
    await render(schema, { authMode: "token" });
    expect(container.querySelector('[data-testid="jsf-section-conn"]')?.textContent).toContain("Connection");
    expect(labels()).toContain("Token");
    expect(labels()).not.toContain("Connection");
    expect(labels()).not.toContain("Hidden required");
    expect(labels()).not.toContain("Tuning");
    const adv = container.querySelector<HTMLButtonElement>('[data-testid="jsf-section-adv"] button')!;
    await act(async () => adv.click());
    expect(labels()).toContain("Tuning");
  });

  it("switches conditional fields with the value they depend on", async () => {
    await render(schema, { authMode: "connection" });
    expect(labels()).not.toContain("Token");
    expect(labels()).toContain("Connection");
    expect(container.querySelector('[data-testid="config-ref-connection"]')).not.toBeNull();
  });

  it("opens a collapsed section when a validation error lands inside", async () => {
    await render(schema, {}, vi.fn(), { "/tuning": "Must be a number" });
    expect(labels()).toContain("Tuning");
  });

  it("never renders deprecated fields and shows pickers by name instead of IDs", async () => {
    await render(schema, {
      projectId: "proj-1",
      routing: { deliveryAgent: "agent-cto", triageAgentId: "agent-qa", rules: [{ kind: "state", match: "reopened", agentId: "agent-dev" }] },
    });
    expect(labels()).not.toContain("Default agent ID");
    expect(labels()).not.toContain("Triage agent ID");
    expect(container.querySelector('[data-testid="config-ref-project"]')?.textContent).toContain("Controle Online");
    expect(container.querySelector('[data-testid="config-ref-agent"]')?.textContent).toContain("CTO");
    expect(container.querySelector('[data-testid="jsf-item-title"]')?.textContent).toBe("state = reopened → Developer");
    expect(container.querySelector('[data-testid="jsf-summary"]')?.textContent).toBe("Delivered by CTO; 1 rules.");
  });

  it("lays out row items without repeating the field description", async () => {
    await render(schema, { routing: { rules: [{ kind: "state", match: "" }, { kind: "label", match: "" }] } });
    expect(text()).not.toContain("Long repeated help");
    expect(container.querySelectorAll('[data-testid="jsf-item-title"]')).toHaveLength(2);
  });

  it("suggests values by the rule kind", () => {
    const match = (schema.properties!.routing!.properties!.rules!.items!.properties!.match) as JsonSchemaNode;
    expect(resolveSuggestions(match, { kind: "state" }, {})).toEqual(["open", "closed"]);
    expect(resolveSuggestions(match, { kind: "label" }, { labels: ["bug", "ready"] })).toEqual(["bug", "ready"]);
    expect(resolveSuggestions(match, { kind: "other" }, {})).toEqual([]);
  });

  it("skips validation of hidden fields", () => {
    expect(validateJsonSchemaForm(schema, { authMode: "token" })).toEqual({});
    expect(validateJsonSchemaForm(schema, { authMode: "connection" })["/required"]).toBe("This field is required");
  });

  it("migrates a deprecated value into its replacement without deleting it", () => {
    const saved = { routing: { defaultAgentId: "agent-qa", triageAgentId: "agent-cto" } };
    expect(migrateDeprecatedValues(schema, saved)).toEqual({
      routing: { defaultAgentId: "agent-qa", triageAgentId: "agent-cto", deliveryAgent: "agent-qa" },
    });
    const kept = { routing: { defaultAgentId: "agent-qa", deliveryAgent: "agent-dev" } };
    expect(migrateDeprecatedValues(schema, kept)).toBe(kept);
  });
});

