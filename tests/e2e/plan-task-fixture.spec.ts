import { randomUUID } from "node:crypto";
import { expect, test } from "@playwright/test";
import { everydayTasks } from "../runner-e2e/everyday-cases.js";
import { createPlanTaskThroughUi, createTaskFromPromptThroughUi } from "../runner-e2e/plan-task-ui.js";

test("planning fixture creates the exact assignment through the current composer without providers", async ({ page, request }) => {
  const companyResponse = await request.post("/api/companies", { data: { name: `Planning setup ${randomUUID()}` } });
  expect(companyResponse.ok()).toBe(true);
  const company = await companyResponse.json();
  try {
    // These composer-only fixtures must not be scanned by background recovery.
    expect((await request.patch(`/api/companies/${company.id}`, { data: { status: "paused" } })).ok()).toBe(true);
    let lead: { id: string; name: string } | undefined;
    for (const name of ["A Different Owner", "Planning Fixture Lead"]) {
      const response = await request.post(`/api/companies/${company.id}/agents`, { data: {
        name, role: "general", adapterType: "process", adapterConfig: { command: "false" },
        runtimeConfig: { heartbeat: { enabled: false } },
      } });
      expect(response.ok()).toBe(true);
      const agent = await response.json();
      expect((await request.post(`/api/agents/${agent.id}/pause`)).ok()).toBe(true);
      lead = agent;
    }
    const prompt = "Plan the work briefly, then carry it out. Verify a sample order and save the requested result.";
    const created = await createPlanTaskThroughUi({ page, companyId: company.id, issuePrefix: company.issuePrefix,
      agentName: lead!.name, prompt });
    const issue = await (await request.get(`/api/issues/${created.id}`)).json();
    expect(issue).toMatchObject({ companyId: company.id, assigneeAgentId: lead!.id, description: prompt, workMode: "standard" });
    const runs = await request.get(`/api/companies/${company.id}/heartbeat-runs?limit=100`);
    expect(runs.ok()).toBe(true);
    expect(await runs.json()).toEqual([]);
  } finally {
    expect((await request.delete(`/api/companies/${company.id}`)).ok()).toBe(true);
  }
});

test("Skill Studio fixture preserves the fenced checklist in the saved task", async ({ page, request }) => {
  const companyResponse = await request.post("/api/companies", { data: { name: `Skill Studio setup ${randomUUID()}` } });
  expect(companyResponse.ok()).toBe(true);
  const company = await companyResponse.json();
  try {
    const agentResponse = await request.post(`/api/companies/${company.id}/agents`, { data: {
      name: "Skill Studio Fixture Lead", role: "general", adapterType: "process", adapterConfig: { command: "false" },
      runtimeConfig: { heartbeat: { enabled: false } },
    } });
    expect(agentResponse.ok()).toBe(true);
    const agent = await agentResponse.json();
    expect((await request.post(`/api/agents/${agent.id}/pause`)).ok()).toBe(true);

    const fixture = everydayTasks.find(task => task.id === "create-skill-studio")!;
    const prompt = fixture.buildPrompt("fixture");
    const created = await createTaskFromPromptThroughUi({ page, companyId: company.id, issuePrefix: company.issuePrefix,
      agentName: agent.name, prompt });
    const response = await request.get(`/api/issues/${created.id}`);
    expect(response.ok()).toBe(true);
    const issue = await response.json();
    expect(issue.description).toBe(prompt);
    expect(issue.description.match(/^```markdown\n([\s\S]+?)\n```$/m)?.[1]).toBe([
      "---",
      "name: release-readiness-checklist",
      "description: A bounded checklist for validating a release before handoff.",
      "---",
      "",
      "# Release Readiness Checklist",
      "",
      "1. Verify checks.",
      "2. Review evidence.",
      "3. Record the handoff.",
    ].join("\n"));
  } finally {
    expect((await request.delete(`/api/companies/${company.id}`)).ok()).toBe(true);
  }
});


test("everyday fixture preserves prompt, selected project and assignee without providers", async ({ page, request }) => {
  const companyResponse = await request.post("/api/companies", { data: { name: `Everyday setup ${randomUUID()}` } });
  expect(companyResponse.ok()).toBe(true);
  const company = await companyResponse.json();
  try {
    // These composer-only fixtures must not be scanned by background recovery.
    expect((await request.patch(`/api/companies/${company.id}`, { data: { status: "paused" } })).ok()).toBe(true);
    let lead: { id: string; name: string } | undefined;
    for (const name of ["A Different Owner", "Everyday Fixture Lead"]) {
      const response = await request.post(`/api/companies/${company.id}/agents`, { data: {
        name, role: "general", adapterType: "process", adapterConfig: { command: "false" },
        runtimeConfig: { heartbeat: { enabled: false } },
      } });
      expect(response.ok()).toBe(true);
      lead = await response.json();
      expect((await request.post(`/api/agents/${lead!.id}/pause`)).ok()).toBe(true);
    }
    let project: { id: string; name: string } | undefined;
    for (const name of ["A Different Project", "Everyday Fixture Project"]) {
      const response = await request.post(`/api/companies/${company.id}/projects`, { data: { name } });
      expect(response.ok()).toBe(true);
      project = await response.json();
    }
    const prompt = "Delegate the implementation to an engineer, review its delivered files, and finish after the revised result is ready.";
    const created = await createTaskFromPromptThroughUi({ page, companyId: company.id, issuePrefix: company.issuePrefix,
      agentName: lead!.name, projectName: project!.name, prompt });
    const issue = await (await request.get(`/api/issues/${created.id}`)).json();
    expect(issue).toMatchObject({ id: created.id, companyId: company.id, assigneeAgentId: lead!.id,
      projectId: project!.id, description: prompt, workMode: "standard" });
    const runs = await request.get(`/api/companies/${company.id}/heartbeat-runs?limit=100`);
    expect(runs.ok()).toBe(true);
    expect(await runs.json()).toEqual([]);
  } finally {
    expect((await request.delete(`/api/companies/${company.id}`)).ok()).toBe(true);
  }
});
