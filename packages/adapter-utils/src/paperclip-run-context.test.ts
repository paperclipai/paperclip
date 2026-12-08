import { describe, expect, it } from "vitest";
import {
  buildPaperclipWakeEnv,
  createPaperclipRunEnv,
  hasNonEmptyEnvValue,
  renderPaperclipApiAccessNote,
  renderPaperclipEnvNote,
  resolvePaperclipWorkspaceContext,
} from "./paperclip-run-context.js";

describe("resolvePaperclipWorkspaceContext", () => {
  it("normalizes the server-provided workspace and its hints", () => {
    const workspace = resolvePaperclipWorkspaceContext(
      {},
      {
        paperclipWorkspace: {
          cwd: "/work/repo",
          source: "project_primary",
          strategy: "git_worktree",
          workspaceId: "ws-1",
          repoUrl: "https://example.test/repo.git",
          repoRef: "main",
          branchName: "feature/x",
          worktreePath: "/work/repo-wt",
          agentHome: "/home/agent",
        },
        paperclipWorkspaces: [{ id: "a" }, "nope", null, { id: "b" }],
      },
    );
    expect(workspace).toEqual({
      workspaceCwd: "/work/repo",
      source: "project_primary",
      strategy: "git_worktree",
      workspaceId: "ws-1",
      repoUrl: "https://example.test/repo.git",
      repoRef: "main",
      branch: "feature/x",
      worktreePath: "/work/repo-wt",
      agentHome: "/home/agent",
      hints: [{ id: "a" }, { id: "b" }],
      effectiveWorkspaceCwd: "/work/repo",
      cwd: "/work/repo",
    });
  });

  it("uses null for blank optional fields", () => {
    const workspace = resolvePaperclipWorkspaceContext(
      {},
      { paperclipWorkspace: { cwd: "/work/repo", workspaceId: "", repoUrl: "  " } },
    );
    expect(workspace.workspaceId).toBeNull();
    expect(workspace.branch).toBeNull();
    expect(workspace.agentHome).toBeNull();
    expect(workspace.hints).toEqual([]);
  });

  it("prefers a configured cwd over the generic agent-home workspace", () => {
    const workspace = resolvePaperclipWorkspaceContext(
      { cwd: "/pinned" },
      { paperclipWorkspace: { cwd: "/home/agent", source: "agent_home" } },
    );
    expect(workspace.effectiveWorkspaceCwd).toBe("");
    expect(workspace.workspaceCwd).toBe("/home/agent");
    expect(workspace.cwd).toBe("/pinned");
  });

  it("keeps a real project workspace even when a cwd is configured", () => {
    const workspace = resolvePaperclipWorkspaceContext(
      { cwd: "/pinned" },
      { paperclipWorkspace: { cwd: "/work/repo", source: "project_primary" } },
    );
    expect(workspace.cwd).toBe("/work/repo");
  });

  it("falls back to the configured cwd, then the process cwd", () => {
    expect(resolvePaperclipWorkspaceContext({ cwd: "/pinned" }, {}).cwd).toBe("/pinned");
    expect(resolvePaperclipWorkspaceContext({}, {}).cwd).toBe(process.cwd());
  });
});

describe("buildPaperclipWakeEnv", () => {
  it("returns nothing for an empty context", () => {
    expect(buildPaperclipWakeEnv({})).toEqual({});
  });

  it("maps wake fields, preferring the explicit task and wake-comment ids", () => {
    expect(
      buildPaperclipWakeEnv({
        taskId: " task-1 ",
        issueId: "issue-9",
        wakeReason: "issue_assigned",
        wakeCommentId: "wake-comment",
        commentId: "comment",
        approvalId: "approval-1",
        approvalStatus: "approved",
        issueIds: ["a", "  ", "b", 7],
      }),
    ).toEqual({
      PAPERCLIP_TASK_ID: "task-1",
      PAPERCLIP_WAKE_REASON: "issue_assigned",
      PAPERCLIP_WAKE_COMMENT_ID: "wake-comment",
      PAPERCLIP_APPROVAL_ID: "approval-1",
      PAPERCLIP_APPROVAL_STATUS: "approved",
      PAPERCLIP_LINKED_ISSUE_IDS: "a,b",
    });
  });

  it("falls back to issueId and commentId, and reads the issue work mode", () => {
    expect(
      buildPaperclipWakeEnv({
        issueId: "issue-9",
        commentId: "comment",
        paperclipIssue: { workMode: "planning" },
      }),
    ).toEqual({
      PAPERCLIP_TASK_ID: "issue-9",
      PAPERCLIP_ISSUE_WORK_MODE: "planning",
      PAPERCLIP_WAKE_COMMENT_ID: "comment",
    });
  });
});

describe("createPaperclipRunEnv", () => {
  const baseCtx = {
    runId: "run-1",
    agent: { id: "agent-1", companyId: "company-1", name: "Agent", adapterType: "copilot_local", adapterConfig: {} },
    authToken: "run-token",
    context: {
      taskId: "task-1",
      paperclipRuntimeServices: [{ name: "web" }, "junk"],
      paperclipRuntimePrimaryUrl: "http://localhost:4000",
    },
    config: { env: { MY_FLAG: "on", PAPERCLIP_API_KEY: "evil", PAPERCLIP_TASK_ID: "evil", PAPERCLIP_CUSTOM: "ok" } },
  };
  const workspace = resolvePaperclipWorkspaceContext(baseCtx.config, {
    paperclipWorkspace: { cwd: "/work/repo", source: "project_primary", branchName: "feature/x" },
  });

  it("combines identity, run, wake, runtime-service, API key and workspace variables", () => {
    const { env } = createPaperclipRunEnv({
      ctx: baseCtx,
      workspace,
      executionTargetIsRemote: false,
      executionCwd: "/work/repo",
    });

    expect(env).toMatchObject({
      PAPERCLIP_AGENT_ID: "agent-1",
      PAPERCLIP_COMPANY_ID: "company-1",
      PAPERCLIP_RUN_ID: "run-1",
      PAPERCLIP_TASK_ID: "task-1",
      PAPERCLIP_API_KEY: "run-token",
      PAPERCLIP_RUNTIME_SERVICES_JSON: JSON.stringify([{ name: "web" }]),
      PAPERCLIP_RUNTIME_PRIMARY_URL: "http://localhost:4000",
      PAPERCLIP_WORKSPACE_CWD: "/work/repo",
      PAPERCLIP_WORKSPACE_BRANCH: "feature/x",
    });
    expect(env.PAPERCLIP_API_URL).toBeTruthy();
    expect(env).not.toHaveProperty("PAPERCLIP_RUNTIME_SERVICE_INTENTS_JSON");
  });

  it("forwards configured env but never lets it override run-owned variables", () => {
    const { env } = createPaperclipRunEnv({
      ctx: baseCtx,
      workspace,
      executionTargetIsRemote: false,
      executionCwd: "/work/repo",
    });

    expect(env.MY_FLAG).toBe("on");
    expect(env.PAPERCLIP_CUSTOM).toBe("ok");
    expect(env.PAPERCLIP_API_KEY).toBe("run-token");
    expect(env.PAPERCLIP_TASK_ID).toBe("task-1");
  });

  it("leaves the API key unset without a run token", () => {
    const { env } = createPaperclipRunEnv({
      ctx: { ...baseCtx, authToken: undefined },
      workspace,
      executionTargetIsRemote: false,
      executionCwd: "/work/repo",
    });

    expect(env).not.toHaveProperty("PAPERCLIP_API_KEY");
  });

  it("re-points the workspace at the remote directory once it is known", () => {
    const run = createPaperclipRunEnv({
      ctx: baseCtx,
      workspace,
      executionTargetIsRemote: true,
      executionCwd: "/remote/initial",
    });
    expect(run.env.PAPERCLIP_WORKSPACE_CWD).toBe("/remote/initial");

    run.refreshWorkspace("/remote/synced");

    expect(run.env.PAPERCLIP_WORKSPACE_CWD).toBe("/remote/synced");
    expect(Object.values(run.env)).not.toContain("/work/repo");
  });
});

describe("prompt notes", () => {
  it("lists PAPERCLIP_* keys alphabetically and stays empty without any", () => {
    expect(renderPaperclipEnvNote({ HOME: "/h" })).toBe("");
    const note = renderPaperclipEnvNote({ PAPERCLIP_RUN_ID: "r", PAPERCLIP_AGENT_ID: "a", PATH: "/bin" });
    expect(note).toContain("PAPERCLIP_AGENT_ID, PAPERCLIP_RUN_ID");
    expect(note).not.toContain("PATH");
  });

  it("only renders API access guidance when both the URL and key are present", () => {
    expect(renderPaperclipApiAccessNote({ PAPERCLIP_API_URL: "http://x" })).toBe("");
    expect(renderPaperclipApiAccessNote({ PAPERCLIP_API_URL: "http://x", PAPERCLIP_API_KEY: " " })).toBe("");
    expect(renderPaperclipApiAccessNote({ PAPERCLIP_API_URL: "http://x", PAPERCLIP_API_KEY: "k" })).toContain(
      "X-Paperclip-Run-Id",
    );
  });

  it("treats whitespace-only env values as empty", () => {
    expect(hasNonEmptyEnvValue({ A: "  " }, "A")).toBe(false);
    expect(hasNonEmptyEnvValue({ A: "x" }, "A")).toBe(true);
    expect(hasNonEmptyEnvValue({}, "A")).toBe(false);
  });
});
