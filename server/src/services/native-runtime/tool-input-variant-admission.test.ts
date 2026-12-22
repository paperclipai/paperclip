import { describe, expect, it } from "vitest";
import type { Db } from "@paperclipai/db";
import { HttpError } from "../../errors.js";
import { CAPABILITY_SEMANTIC_TOOL_CATALOG, providerToolSchemaShapeIssues } from "../../vendor/paperclip-runner/index.js";
import { RUNTIME_CONNECTION_TOOL_DEFINITIONS } from "../connection-tool-definitions.js";
import { DOWNLOAD_ARTIFACT_DEFINITION } from "./artifact-transfer.js";
import { READ_CHAT_ATTACHMENT_TOOL_DEFINITION } from "./chat-attachment-read.js";
import { LIST_CHAT_ATTACHMENTS_TOOL_DEFINITION, REUSE_CHAT_ATTACHMENT_TOOL_DEFINITION } from "./chat-attachment-reuse.js";
import { READ_CURRENT_WAKE_COMMENTS_TOOL_DEFINITION } from "./current-wake-comments.js";
import { GENERATE_IMAGE_DEFINITION } from "./generate-image-tool.js";
import { SKILL_LIBRARY_TOOL_DEFINITIONS } from "./native-skill-library-tools.js";
import { SessionAuthorityEpoch } from "./native-session-executor.js";
import { PaperclipRunnerToolAuthority } from "./paperclip-runner-tool-authority.js";
import { runnerBridgeDefinitions } from "./runner-bridge-tools.js";
import { TASK_ATTACHMENT_DEFINITIONS } from "./runner-task-attachments.js";
import { READ_TOOL_RESULT_DEFINITION } from "./runner-tool-results.js";
import { RUN_PAPERCLIP_SCRIPT_DEFINITION } from "./run-paperclip-script.js";

const A = "00000000-0000-4000-8000-000000000101";
const binding = { companyId: A, agentId: A, issueId: A, runId: A };

describe("agent-facing tool input schemas", () => {
  it("are plain objects with named top-level properties", () => {
    const tools: Array<{ name: unknown; inputSchema: unknown }> = [
      ...CAPABILITY_SEMANTIC_TOOL_CATALOG.map(tool => ({ name: tool.operationId, inputSchema: tool.inputSchema })),
      ...RUNTIME_CONNECTION_TOOL_DEFINITIONS, DOWNLOAD_ARTIFACT_DEFINITION, GENERATE_IMAGE_DEFINITION,
      READ_CURRENT_WAKE_COMMENTS_TOOL_DEFINITION, LIST_CHAT_ATTACHMENTS_TOOL_DEFINITION, REUSE_CHAT_ATTACHMENT_TOOL_DEFINITION,
      READ_CHAT_ATTACHMENT_TOOL_DEFINITION, READ_TOOL_RESULT_DEFINITION, ...TASK_ATTACHMENT_DEFINITIONS, ...SKILL_LIBRARY_TOOL_DEFINITIONS,
      ...runnerBridgeDefinitions({ workspace: true, skills: true, api: true, mode: "standard" }),
      RUN_PAPERCLIP_SCRIPT_DEFINITION,
    ];
    const offenders = tools.flatMap(tool => {
      const issues = providerToolSchemaShapeIssues(tool.inputSchema);
      return issues.length ? [`${String(tool.name)}: ${issues.join(", ")}`] : [];
    });
    expect(tools.length).toBeGreaterThan(60);
    expect(offenders).toEqual([]);
  });
});

describe("server-side tool input variants", () => {
  const authority = new PaperclipRunnerToolAuthority({} as Db, binding);
  const reject = (tool: string, args: unknown) => authority.execute({ tool, callId: "c", arguments: args }).then(() => null, (error: unknown) => error);

  it("refuses human-input variants missing required payload fields with a named 422 before any dispatch", async () => {
    const error = await reject("request_human_input", { idempotencyKey: "k", interactionKind: "project_git_authorization", title: "T", prompt: "P", continuationPolicy: "wake_assignee", payload: {} });
    expect(error).toBeInstanceOf(HttpError);
    expect((error as HttpError).status).toBe(422);
    expect((error as HttpError).message).toBe("Invalid tool input for request_human_input: project_git_authorization requires payload.projectId, the project's UUID.");
    const questions = await reject("request_human_input", { idempotencyKey: "k", interactionKind: "questions", title: "T", prompt: "P", continuationPolicy: "wake_assignee", payload: { version: 1 } });
    expect((questions as HttpError).message).toContain('interactionKind: "questions" requires payload.questionSet');
  });

  it("lets the repeated failure guard stop the third identical variant rejection", async () => {
    const epoch = new SessionAuthorityEpoch(A, authority);
    const args = { idempotencyKey: "k", interactionKind: "project_git_authorization", title: "T", prompt: "P", continuationPolicy: "wake_assignee", payload: {} };
    const messages: string[] = [];
    for (const callId of ["1", "2", "3"]) {
      messages.push(await epoch.execute({ tool: "request_human_input", callId, arguments: args }).then(() => "ran", (error: Error) => error.message));
    }
    expect(messages[0]).toMatch(/^Invalid tool input for request_human_input: project_git_authorization requires payload\.projectId/);
    expect(messages[1]).toContain("This exact call has now failed 2 times with the same arguments.");
    expect(messages[2]).toMatch(/^This call was not run: request_human_input already failed 2 times/);
  });
});
