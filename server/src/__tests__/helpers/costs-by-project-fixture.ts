import { randomUUID } from "node:crypto";
import {
  agents,
  companies,
  createDb,
  issues,
  projects,
} from "@paperclipai/db";

export async function seedByProjectCompanyFixture(
  db: ReturnType<typeof createDb>,
  options: {
    label: string;
    includeForeignCompany?: boolean;
    includeExtraIssues?: boolean;
  },
) {
  const companyId = randomUUID();
  const agentId = randomUUID();
  const projectA = randomUUID();
  const projectB = randomUUID();
  const issueA = randomUUID();
  const issueB = randomUUID();
  const suffix = companyId.replace(/-/g, "").slice(0, 5).toUpperCase();

  const companyRows = [
    {
      id: companyId,
      name: `${options.label} Co`,
      issuePrefix: `P${suffix}`,
      requireBoardApprovalForNewAgents: false,
    },
  ];
  const agentRows = [
    {
      id: agentId,
      companyId,
      name: "Project Agent",
      role: "engineer",
      status: "active",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
    },
  ];
  const projectRows = [
    { id: projectA, companyId, name: "Alpha Project" },
    { id: projectB, companyId, name: "Beta Project" },
  ];
  const issueRows: Array<typeof issues.$inferInsert> = [
    { id: issueA, companyId, projectId: projectA, title: "Alpha issue", issueNumber: 1, identifier: `P${suffix}-1` },
    { id: issueB, companyId, projectId: projectB, title: "Beta issue", issueNumber: 2, identifier: `P${suffix}-2` },
  ];

  let issueA2: string | null = null;
  let issueNullProject: string | null = null;
  if (options.includeExtraIssues) {
    issueA2 = randomUUID();
    issueNullProject = randomUUID();
    issueRows.push(
      { id: issueA2, companyId, projectId: projectA, title: "Alpha issue 2", issueNumber: 3, identifier: `P${suffix}-3` },
      { id: issueNullProject, companyId, projectId: null, title: "Unassigned issue", issueNumber: 4, identifier: `P${suffix}-4` },
    );
  }

  let foreignCompanyId: ReturnType<typeof randomUUID> | null = null;
  let foreignIssue: ReturnType<typeof randomUUID> | null = null;
  if (options.includeForeignCompany) {
    const createdForeignCompanyId = randomUUID();
    foreignCompanyId = createdForeignCompanyId;
    const foreignAgentId = randomUUID();
    const foreignProject = randomUUID();
    const createdForeignIssue = randomUUID();
    foreignIssue = createdForeignIssue;
    const foreignSuffix = createdForeignCompanyId.replace(/-/g, "").slice(0, 5).toUpperCase();
    companyRows.push({
      id: createdForeignCompanyId,
      name: `${options.label} Foreign Co`,
      issuePrefix: `F${foreignSuffix}`,
      requireBoardApprovalForNewAgents: false,
    });
    agentRows.push({
      id: foreignAgentId,
      companyId: createdForeignCompanyId,
      name: "Foreign Agent",
      role: "engineer",
      status: "active",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
    });
    projectRows.push({ id: foreignProject, companyId: createdForeignCompanyId, name: "Foreign Project" });
    issueRows.push({
      id: createdForeignIssue,
      companyId: createdForeignCompanyId,
      projectId: foreignProject,
      title: "Foreign issue",
      issueNumber: 1,
      identifier: `F${foreignSuffix}-1`,
    });
  }

  await db.insert(companies).values(companyRows);
  await db.insert(agents).values(agentRows);
  await db.insert(projects).values(projectRows);
  await db.insert(issues).values(issueRows);

  return {
    companyId,
    foreignCompanyId,
    agentId,
    projectA,
    projectB,
    issueA,
    issueA2,
    issueB,
    issueNullProject,
    foreignIssue,
  };
}
