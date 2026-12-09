import { getTableName } from "drizzle-orm";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { REDACTED_EVENT_VALUE } from "../redaction.js";

const registry = vi.hoisted(() => ({
  redactionValuesForRun: vi.fn(async (_companyId: string, _runId: string): Promise<string[]> => []),
  redactionValuesForIssue: vi.fn(async (_companyId: string, _issueId: string): Promise<string[]> => []),
  redactForIssueNotification: vi.fn(async <T>(_companyId: string, _issueId: string, value: T): Promise<T> => value),
}));

vi.mock("../services/run-secret-redaction.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../services/run-secret-redaction.js")>()),
  createRunSecretRedactionRegistry: () => registry,
}));

const { secretSafeTaskTitle } = await import("../services/task-title-secrets.js");
const { activityToastIdentity } = await import("../realtime/activity-toast-identity.js");

function database() {
  return { select: () => {
    let table = "";
    const query = {
      from: (value: Parameters<typeof getTableName>[0]) => { table = getTableName(value); return query; },
      where: () => query,
      then: (resolve: (rows: unknown[]) => unknown) => Promise.resolve(table === "instance_settings"
        ? [{ id: "settings", general: { censorUsernameInLogs: false }, experimental: {} }] : []).then(resolve),
      limit: async () => {
        if (table === "issues") return [{ identifier: "PAP-5", title: "Fix staging notifications", conversationAgentId: null }];
        if (table === "issue_comments") return [{ body: "Comment that may hold a secret" }];
        return [];
      },
    };
    return query;
  } };
}

beforeEach(() => {
  registry.redactionValuesForRun.mockReset().mockResolvedValue([]);
  registry.redactionValuesForIssue.mockReset().mockResolvedValue([]);
  registry.redactForIssueNotification.mockReset().mockImplementation(async (_c, _i, value) => value);
});

describe("secretSafeTaskTitle", () => {
  it("removes secrets registered by the writing run and by the task's runs", async () => {
    registry.redactionValuesForRun.mockResolvedValue(["run-secret-value"]);
    registry.redactionValuesForIssue.mockResolvedValue(["task-secret-value"]);
    const title = await secretSafeTaskTitle({} as never, {
      companyId: "company", issueId: "task", runIds: ["run", null, "run"],
      title: "Rotate run-secret-value and task-secret-value",
    });
    expect(title).toBe(`Rotate ${REDACTED_EVENT_VALUE} and ${REDACTED_EVENT_VALUE}`);
    expect(registry.redactionValuesForRun).toHaveBeenCalledTimes(1);
    expect(registry.redactionValuesForRun).toHaveBeenCalledWith("company", "run");
    expect(registry.redactionValuesForIssue).toHaveBeenCalledWith("company", "task");
  });

  it("removes credential-shaped text even without a run", async () => {
    const title = await secretSafeTaskTitle({} as never, {
      companyId: "company", title: "Use Authorization: Bearer abcdefghijklmnopqrstuvwxyz0123456789",
    });
    expect(title).not.toContain("abcdefghijklmnopqrstuvwxyz0123456789");
    expect(registry.redactionValuesForIssue).not.toHaveBeenCalled();
  });

  it("leaves an ordinary title unchanged", async () => {
    expect(await secretSafeTaskTitle({} as never, { companyId: "company", issueId: "task", title: "Ship the release notes" }))
      .toBe("Ship the release notes");
  });
});

describe("task notification titles", () => {
  it("keeps the stored task name when the comment check cannot run on a busy task", async () => {
    registry.redactForIssueNotification.mockRejectedValue(new Error("Task notification redaction budget exceeded"));
    const identity = await activityToastIdentity(database() as never, "company", {
      action: "issue.comment_added", entityType: "issue", entityId: "task", actorType: "system",
      details: { commentId: "comment-1" },
    });
    expect(identity).toMatchObject({ issueIdentifier: "PAP-5", issueTitle: "Fix staging notifications" });
    expect(JSON.stringify(identity)).not.toContain("Comment that may hold a secret");
  });

  it("does not run the task's secret history check for the title alone", async () => {
    const identity = await activityToastIdentity(database() as never, "company", {
      action: "issue.updated", entityType: "issue", entityId: "task", actorType: "system", details: { status: "done" },
    });
    expect(identity).toMatchObject({ issueTitle: "Fix staging notifications" });
    expect(registry.redactForIssueNotification).not.toHaveBeenCalled();
  });
});
