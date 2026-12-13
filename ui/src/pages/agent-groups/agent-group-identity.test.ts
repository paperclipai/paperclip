import { describe, expect, it } from "vitest";
import type { AgentGroupConnection, ToolConnection } from "@paperclipai/shared";
import type { CurrentBoardAccess } from "@/api/access";
import { assignedConnectionIdentity, canManageAgentGroups, groupAssignmentOutcome } from "./agent-group-identity";

function connection(credentialPolicy: ToolConnection["credentialPolicy"], sourceTemplateKey?: string) {
  return { credentialPolicy, config: sourceTemplateKey ? { sourceTemplateKey } : {} } as Pick<
    ToolConnection,
    "credentialPolicy" | "config"
  >;
}

function assigned(overrides: Partial<AgentGroupConnection>): AgentGroupConnection {
  return {
    connectionId: "connection-1",
    connectionName: "GitHub",
    appKey: "github",
    identity: "personal",
    accountLogin: null,
    missingAgentIds: [],
    assignedAt: new Date("2026-12-01T00:00:00Z"),
    ...overrides,
  };
}

describe("groupAssignmentOutcome", () => {
  it("says a dedicated GitHub account opens pull requests in its own name", () => {
    expect(groupAssignmentOutcome(connection("per_agent", "github"))).toContain(
      "Pull requests open in that account's name.",
    );
  });

  it("says a dedicated account covers routines for other apps", () => {
    expect(groupAssignmentOutcome(connection("per_agent"))).toBe(
      "Agents in this group use this connection's dedicated account for all their work, including routines.",
    );
  });

  it("describes a shared account", () => {
    expect(groupAssignmentOutcome(connection("shared"))).toBe(
      "Agents in this group use this connection's shared account.",
    );
  });

  it("says a personal GitHub connection opens pull requests in the requester's name", () => {
    expect(groupAssignmentOutcome(connection("per_user", "github"))).toContain(
      "Pull requests open in that person's name.",
    );
  });

  it("describes a personal connection for other apps", () => {
    expect(groupAssignmentOutcome(connection("per_user_with_fallback"))).toBe(
      "Agents in this group use the account of the person who gives the instructions.",
    );
  });
});

describe("assignedConnectionIdentity", () => {
  it("names the dedicated login when it is known", () => {
    expect(assignedConnectionIdentity(assigned({ identity: "dedicated", accountLogin: "release-bot" }))).toBe(
      "Uses @release-bot",
    );
    expect(assignedConnectionIdentity(assigned({ identity: "dedicated" }))).toBe("Uses the dedicated account");
  });

  it("describes personal and shared identities", () => {
    expect(assignedConnectionIdentity(assigned({ identity: "personal" }))).toBe(
      "Uses the account of the person who gives instructions",
    );
    expect(assignedConnectionIdentity(assigned({ identity: "shared" }))).toBe("Uses the shared account");
  });
});

describe("canManageAgentGroups", () => {
  function access(membershipRole: string, overrides: Partial<CurrentBoardAccess> = {}) {
    return {
      source: "session",
      isInstanceAdmin: false,
      memberships: [{ companyId: "company-1", status: "active", membershipRole }],
      ...overrides,
    } as unknown as CurrentBoardAccess;
  }

  it("lets company owners and admins manage groups", () => {
    expect(canManageAgentGroups("company-1", access("owner"))).toBe(true);
    expect(canManageAgentGroups("company-1", access("admin"))).toBe(true);
  });

  it("refuses other members and other companies", () => {
    expect(canManageAgentGroups("company-1", access("member"))).toBe(false);
    expect(canManageAgentGroups("company-2", access("owner"))).toBe(false);
    expect(canManageAgentGroups("company-1", undefined)).toBe(false);
  });

  it("lets instance admins manage groups", () => {
    expect(canManageAgentGroups("company-2", access("member", { isInstanceAdmin: true }))).toBe(true);
  });
});
