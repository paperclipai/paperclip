import { describe, expect, it } from "vitest";
import { exportWorkflow } from "../src/awp/export.js";
import { orderSteps, planWorkflow } from "../src/awp/plan.js";
import { STARTER_MANIFEST } from "../src/ui/starter.js";
import { TICKET_OPTIMIZER } from "./fixtures.js";

const agents = [{ id: "agent-1", name: "Optimizer", urlKey: "optimizer" }];

describe("planWorkflow", () => {
  it("maps each step to an issue and keeps tool steps away from agents", () => {
    const result = planWorkflow(TICKET_OPTIMIZER, { agents });
    expect(result.diagnostics.filter((entry) => entry.severity === "error")).toEqual([]);
    expect(result.plan?.title).toBe("ticket-optimizer 0.1.0");
    expect(result.plan?.digest).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(result.plan?.steps.map((step) => [step.id, step.executor, step.assigneeAgentId, step.dependsOn])).toEqual([
      ["read", "operator", null, []],
      ["optimize", "agent", "agent-1", ["read"]],
      ["write", "operator", null, ["read", "optimize"]],
    ]);
    expect(result.plan?.steps[0].description).toContain("jira.getTicket");
    expect(result.plan?.steps[0].description).toContain("Do not assign this task to an agent");
    expect(result.plan?.steps[1].description).toContain("awp-output-update");
    expect(result.plan?.steps[1].description).toContain("document `awp-output-ticket` of the task for step `read`");
    expect(result.plan?.notEnforced).toEqual(["budget limits", "tool permissions"]);
  });

  it("uses an explicit agent mapping and reports an agent that is not found", () => {
    const mapped = planWorkflow(TICKET_OPTIMIZER, { agents: [{ id: "agent-9", name: "Editor", urlKey: "editor" }], agentMapping: { optimizer: "agent-9" } });
    expect(mapped.plan?.steps[1].assigneeAgentId).toBe("agent-9");
    const missing = planWorkflow(TICKET_OPTIMIZER, { agents: [] });
    expect(missing.plan?.steps[1].assigneeAgentId).toBeNull();
    expect(missing.plan?.steps[1].notes[0]).toContain("No Paperclip agent matches");
  });

  it("rejects an invalid manifest with the diagnostics of the AWP validator", () => {
    const result = planWorkflow(TICKET_OPTIMIZER.replace("agent: optimizer", "agent: nobody"), { agents });
    expect(result.valid).toBe(false);
    expect(result.plan).toBeNull();
    expect(result.diagnostics.some((entry) => entry.severity === "error" && entry.path === "/spec/workflow/1/agent")).toBe(true);
  });

  it("describes the request of a tool step on an HTTP API", () => {
    const source = TICKET_OPTIMIZER
      .replace(/  mcpServers:\n(      .*\n|    - .*\n)+/, `  secrets:
    - name: JIRA_TOKEN
      source: env
      scope:
        - jira
  httpApis:
    - name: jira
      baseUrl: https://tickets.example.com/rest/api/3
      auth:
        secretRef: JIRA_TOKEN
      operations:
        - name: getTicket
          method: GET
          path: /issue/{id}
        - name: writeTicket
          method: PUT
          path: /issue/{id}
          body: fields
`);
    const result = planWorkflow(source, { agents: [] });
    expect(result.diagnostics.filter((entry) => entry.severity === "error")).toEqual([]);
    const read = result.plan?.steps.find((step) => step.id === "read");
    expect(read?.executor).toBe("operator");
    expect(read?.description).toContain("The request is `GET https://tickets.example.com/rest/api/3/issue/{id}`.");
    expect(read?.description).toContain("The credential is the secret `JIRA_TOKEN`. It is not in the manifest.");
    expect(result.plan?.steps.find((step) => step.id === "write")?.description).toContain("The argument `fields` is the JSON request body.");
  });

  it("rejects a manifest that is not a workflow", () => {
    const policy = "apiVersion: awp.agenticworkflowprotocol.org/v1\nkind: Policy\nmetadata:\n  name: p\nspec:\n  version: 1.0.0\n  owner:\n    team: t\n  rules:\n    - id: r\n      when:\n        - key: action\n          operator: in\n          values: [git.push]\n      effect: deny\n";
    const result = planWorkflow(policy);
    expect(result.valid).toBe(false);
    expect(result.diagnostics.at(-1)?.code).toBe("awp.kind");
  });

  it("converts a manifest of an alpha version", () => {
    const result = planWorkflow(STARTER_MANIFEST.replace("/v1\n", "/v1alpha4\n"), { agents: [] });
    expect(result.valid).toBe(true);
    expect(result.plan?.apiVersion).toBe("awp.agenticworkflowprotocol.org/v1");
    expect(result.plan?.notes[0]).toContain("converted from");
  });

  it("plans the starter manifest with a human approval step", () => {
    const result = planWorkflow(STARTER_MANIFEST, { agents: [{ id: "a", name: "Writer", urlKey: "writer" }] });
    expect(result.diagnostics.filter((entry) => entry.severity === "error")).toEqual([]);
    expect(result.plan?.steps.map((step) => step.executor)).toEqual(["agent", "human", "agent"]);
  });

  it("orders steps so that dependencies come first", () => {
    const plan = planWorkflow(TICKET_OPTIMIZER, { agents }).plan;
    const reversed = [...(plan?.steps ?? [])].reverse();
    expect(orderSteps(reversed).map((step) => step.id)).toEqual(["read", "optimize", "write"]);
  });
});

describe("exportWorkflow", () => {
  it("gives each step a different id when titles collide with a generated id", () => {
    const result = exportWorkflow({
      name: "Drafts",
      description: null,
      ownerTeam: "marketing",
      agents: [],
      issues: ["Draft", "Draft", "Draft-2", "Draft"].map((title, index) => ({ id: `i${index}`, title, description: null, assigneeAgentId: null, blockedByIssueIds: [] })),
    });
    const ids = [...result.yaml.matchAll(/^    - id: (.+)$/gm)].map((match) => match[1]);
    expect(ids).toHaveLength(4);
    expect(new Set(ids).size).toBe(4);
    expect(result.valid).toBe(true);
  });


  it("writes a valid AWP manifest from issues, blockers and agents", () => {
    const result = exportWorkflow({
      name: "Launch the Q3 Campaign!",
      description: "Plan and ship.",
      ownerTeam: "marketing",
      agents: [{ id: "a1", name: "Copy Writer", urlKey: "copy-writer", adapterType: "claude_local", model: "example-model" }],
      issues: [
        { id: "i1", title: "Draft copy", description: "Write the copy.", assigneeAgentId: "a1", blockedByIssueIds: [] },
        { id: "i2", title: "Sign off", description: null, assigneeAgentId: null, blockedByIssueIds: ["i1"] },
        { id: "i3", title: "Draft copy", description: "Write the second copy.", assigneeAgentId: "a1", blockedByIssueIds: ["i2", "unknown"] },
      ],
    });
    expect(result.diagnostics.filter((entry) => entry.severity === "error")).toEqual([]);
    expect(result.valid).toBe(true);
    expect(result.yaml).toContain("name: launch-the-q3-campaign");
    expect(result.yaml).toContain("id: draft-copy-2");
    expect(result.yaml).toContain("type: approval");
    const plan = planWorkflow(result.yaml, { agents: [{ id: "a1", name: "Copy Writer", urlKey: "copy-writer" }] }).plan;
    expect(plan?.steps.map((step) => [step.id, step.executor, step.dependsOn])).toEqual([
      ["draft-copy", "agent", []],
      ["sign-off", "human", ["draft-copy"]],
      ["draft-copy-2", "agent", ["sign-off"]],
    ]);
  });
});
