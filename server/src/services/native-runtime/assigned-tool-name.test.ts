import { afterEach, describe, expect, it, vi } from "vitest";
import { directAppToolName, nativeAppToolDigest } from "@paperclipai/shared";
import type { Db } from "@paperclipai/db";
import type { ToolGatewayDescriptor, ToolGatewayService } from "../tool-gateway.js";
import * as directCandidates from "../tool-access/profiles/direct-candidates.js";
import { createToolCallProgressReporter } from "../tool-call-progress.js";
import {
  ASSIGNED_TOOL_NAME_MAX_LENGTH,
  assignedToolName,
  CALL_TOOL,
  createAssignedMcpTools,
  legacyAssignedToolName,
  SEARCH_TOOL,
} from "./assigned-mcp-tools.js";
import {
  buildLegacyDirectNameIndex,
  legacyDirectAppToolName,
  resolveDirectToolName,
} from "./assigned-tool-name.js";
import { createLiveAssignedMcpTools } from "./live-assigned-mcp-tools.js";

const ANTIGRAVITY_MCP_PREFIX = "mcp_paperclip_";
const GEMINI_TOOL_NAME_MAX_LENGTH = 64;

const GITHUB_GALLERY_ACTIONS = [
  "add_comment_to_pending_review",
  "add_issue_comment",
  "assign_copilot_to_issue",
  "create_and_submit_pull_request_review",
  "create_branch",
  "create_issue",
  "create_or_update_file_contents",
  "create_pending_pull_request_review",
  "create_pull_request",
  "create_repository",
  "delete_file",
  "delete_pending_pull_request_review",
  "fork_repository",
  "get_code_scanning_alert",
  "get_commit",
  "get_file_contents",
  "get_issue",
  "get_issue_comments",
  "get_me",
  "get_pull_request",
  "get_pull_request_comments",
  "get_pull_request_diff",
  "get_pull_request_files",
  "get_pull_request_reviews",
  "get_pull_request_status",
  "get_secret_scanning_alert",
  "get_tag",
  "list_branches",
  "list_code_scanning_alerts",
  "list_commits",
  "list_issues",
  "list_notifications",
  "list_pull_requests",
  "list_secret_scanning_alerts",
  "list_tags",
  "merge_pull_request",
  "push_files",
  "request_copilot_review",
  "search_code",
  "search_issues",
  "search_repositories",
  "search_users",
  "submit_pending_pull_request_review",
  "update_issue",
  "update_pull_request_branch",
] as const;

function descriptor(name: string, risk: ToolGatewayDescriptor["risk"] = "read"): ToolGatewayDescriptor {
  return {
    name,
    displayName: name,
    description: `Run ${name}`,
    parametersSchema: {
      type: "object",
      properties: { owner: { type: "string" }, repo: { type: "string" } },
      required: ["owner", "repo"],
    },
    pluginId: "github",
    providerType: "mcp_remote_http",
    risk,
  };
}

describe("assignedToolName 50-char Antigravity cap", () => {
  it("keeps all 45 GitHub gallery assigned and direct tool names <=50 chars and collision-free", () => {
    const assignedNames = new Set<string>();
    const directNames = new Set<string>();
    for (const namespace of ["mcp.app-gallery-github-a1b2c3d4", "mcp.github-a1b2c3d4"]) {
      for (const action of GITHUB_GALLERY_ACTIONS) {
        const gatewayName = `${namespace}:${action}`;
        const assigned = assignedToolName(gatewayName);
        const direct = directAppToolName(assigned, "abcdef0123456789".repeat(4));
        expect(assigned.length, gatewayName).toBeLessThanOrEqual(ASSIGNED_TOOL_NAME_MAX_LENGTH);
        expect(`${ANTIGRAVITY_MCP_PREFIX}${assigned}`.length, gatewayName).toBeLessThanOrEqual(
          GEMINI_TOOL_NAME_MAX_LENGTH,
        );
        expect(direct.length, gatewayName).toBeLessThanOrEqual(ASSIGNED_TOOL_NAME_MAX_LENGTH);
        expect(`${ANTIGRAVITY_MCP_PREFIX}${direct}`.length, gatewayName).toBeLessThanOrEqual(
          GEMINI_TOOL_NAME_MAX_LENGTH,
        );
        expect(assigned).toMatch(/^app_[A-Za-z0-9_]+_[0-9a-f]{12}$/);
        expect(direct).toMatch(/^app_[A-Za-z0-9_]+_[0-9a-f]{12}_v[0-9a-f]{12}$/);
        assignedNames.add(assigned);
        directNames.add(direct);
      }
    }
    expect(assignedNames.size).toBe(GITHUB_GALLERY_ACTIONS.length * 2);
    expect(directNames.size).toBe(GITHUB_GALLERY_ACTIONS.length * 2);
  });

  it("handles extreme provider/action lengths, missing colons, and punctuation without exceeding 50 chars", () => {
    const extremeInputs = [
      `mcp.${"very-long-provider-name-".repeat(6)}:${"very_long_action_name_".repeat(6)}`,
      `mcp.short:${"x".repeat(120)}`,
      `${"p".repeat(120)}:a`,
      `${"no-colon-segment-".repeat(10)}`,
      `a${"_".repeat(40)}b:${"c"}${"_".repeat(40)}d`,
      ":::",
      "mcp.dup-provider-12345678:create_or_update_file_contents_v1",
      "mcp.dup-provider-12345678:create_or_update_file_contents_v2",
    ];
    const seen = new Set<string>();
    for (const input of extremeInputs) {
      const assigned = assignedToolName(input);
      const direct = directAppToolName(assigned, "0123456789abcdef".repeat(4));
      expect(assigned.length, input).toBeLessThanOrEqual(ASSIGNED_TOOL_NAME_MAX_LENGTH);
      expect(`${ANTIGRAVITY_MCP_PREFIX}${assigned}`.length, input).toBeLessThanOrEqual(
        GEMINI_TOOL_NAME_MAX_LENGTH,
      );
      expect(direct.length, input).toBeLessThanOrEqual(ASSIGNED_TOOL_NAME_MAX_LENGTH);
      expect(`${ANTIGRAVITY_MCP_PREFIX}${direct}`.length, input).toBeLessThanOrEqual(
        GEMINI_TOOL_NAME_MAX_LENGTH,
      );
      seen.add(assigned);
    }
    expect(seen.size).toBe(extremeInputs.length);
  });

  it("advertises <=50-char names in createAssignedMcpTools and accepts legacy 64-char aliases in call/schema lookup", async () => {
    const gatewayName = "mcp.app-gallery-github-a1b2c3d4:create_pull_request";
    const listToolsForNamedGateway = vi.fn().mockResolvedValue([descriptor(gatewayName, "write")]);
    const executeTool = vi.fn().mockResolvedValue({ status: "completed", result: { ok: true } });
    const gateway = { listToolsForNamedGateway, executeTool } as unknown as ToolGatewayService;
    const assigned = await createAssignedMcpTools({
      gateway,
      gatewayPublicId: "gw-test",
      bearerToken: "tok-test",
    });
    try {
      const definitions = assigned.definitions();
      expect(definitions).toHaveLength(1);
      const currentName = String(definitions[0]!.name);
      const legacyName = legacyAssignedToolName(gatewayName);
      expect(currentName).toBe(assignedToolName(gatewayName));
      expect(currentName.length).toBeLessThanOrEqual(ASSIGNED_TOOL_NAME_MAX_LENGTH);
      expect(`${ANTIGRAVITY_MCP_PREFIX}${currentName}`.length).toBeLessThanOrEqual(
        GEMINI_TOOL_NAME_MAX_LENGTH,
      );
      expect(legacyName.length).toBeGreaterThan(ASSIGNED_TOOL_NAME_MAX_LENGTH);

      const searchResult = (await assigned.execute({
        tool: SEARCH_TOOL,
        arguments: { query: "create_pull_request" },
      })) as { tools: Array<{ name: string }> };
      expect(searchResult.tools.map((tool) => tool.name)).toEqual([currentName]);

      const schemaResult = (await assigned.execute({
        tool: SEARCH_TOOL,
        arguments: { query: "", schemaTool: legacyName, schemaOffset: 0 },
      })) as { name: string; schemaJson: string };
      expect(schemaResult.name).toBe(currentName);
      expect(schemaResult.schemaJson).toContain('"owner"');

      await assigned.execute({
        tool: CALL_TOOL,
        arguments: { name: legacyName, arguments: { owner: "acme", repo: "app" } },
      });
      expect(executeTool).toHaveBeenCalledWith(
        expect.objectContaining({
          tool: gatewayName,
          parameters: { owner: "acme", repo: "app" },
        }),
      );
    } finally {
      assigned.close();
    }
  });

  it("reports <=50-char nativeToolName through tool-call progress", () => {
    const gatewayName = "mcp.app-gallery-github-a1b2c3d4:create_pull_request";
    const published: Array<{ payload: Record<string, unknown> }> = [];
    const reporter = createToolCallProgressReporter({
      companyId: "company-1",
      runId: "run-1",
      issueId: "issue-1",
      agentId: "agent-1",
      invocationId: "inv-1",
      toolName: gatewayName,
      startedAt: new Date("2026-12-22T00:00:00Z"),
      publish: (event) => {
        published.push(event);
      },
      save: async () => {},
    });
    reporter.report({ progress: 1, total: 2, message: "Creating pull request" });
    expect(published).toHaveLength(1);
    const nativeName = String(published[0]!.payload.nativeToolName);
    expect(nativeName).toBe(assignedToolName(gatewayName));
    expect(nativeName.length).toBeLessThanOrEqual(ASSIGNED_TOOL_NAME_MAX_LENGTH);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("resolves unambiguous legacy direct names in has, isReadOnlyTool, and execute without advertising them", async () => {
    const readGatewayName = "mcp.app-gallery-github-a1b2c3d4:get_pull_request_files";
    const writeGatewayName = "mcp.app-gallery-github-a1b2c3d4:create_pull_request";
    const sharedDisplayName = "Shared GitHub Action";
    const listToolsForNamedGateway = vi.fn().mockResolvedValue([
      { ...descriptor(readGatewayName, "read"), displayName: sharedDisplayName },
      { ...descriptor(writeGatewayName, "write"), displayName: sharedDisplayName },
    ]);
    const executeTool = vi.fn().mockResolvedValue({ status: "completed", result: { ok: true } });
    const gateway = { listToolsForNamedGateway, executeTool } as unknown as ToolGatewayService;
    const assigned = await createAssignedMcpTools({
      gateway,
      gatewayPublicId: "gw-direct-legacy",
      bearerToken: "tok-direct-legacy",
    });
    try {
      const currentRead = assignedToolName(readGatewayName);
      const currentWrite = assignedToolName(writeGatewayName);
      const legacyRead = legacyAssignedToolName(readGatewayName);
      const legacyWrite = legacyAssignedToolName(writeGatewayName);

      expect(legacyRead).not.toBe(currentRead);
      expect(legacyWrite).not.toBe(currentWrite);
      expect(legacyRead.length).toBeGreaterThan(ASSIGNED_TOOL_NAME_MAX_LENGTH);
      expect(legacyWrite.length).toBeGreaterThan(ASSIGNED_TOOL_NAME_MAX_LENGTH);

      const advertisedNames = assigned.definitions().map((def) => String(def.name));
      expect(advertisedNames).toEqual([currentRead, currentWrite]);
      expect(advertisedNames).not.toContain(legacyRead);
      expect(advertisedNames).not.toContain(legacyWrite);

      expect(assigned.has(currentRead)).toBe(true);
      expect(assigned.has(legacyRead)).toBe(true);
      expect(assigned.has(legacyWrite)).toBe(true);
      expect(assigned.has(readGatewayName)).toBe(false);
      expect(assigned.has(sharedDisplayName)).toBe(false);
      expect(assigned.has(` ${legacyRead} `)).toBe(false);

      expect(assigned.isReadOnlyTool?.({ tool: legacyRead, arguments: {} })).toBe(true);
      expect(assigned.isReadOnlyTool?.({ tool: legacyWrite, arguments: {} })).toBe(false);
      expect(assigned.isReadOnlyTool?.({ tool: readGatewayName, arguments: {} })).toBe(false);
      expect(
        assigned.isReadOnlyTool?.({ tool: CALL_TOOL, arguments: { name: legacyRead, arguments: {} } }),
      ).toBe(true);
      expect(
        assigned.isReadOnlyTool?.({ tool: CALL_TOOL, arguments: { name: legacyWrite, arguments: {} } }),
      ).toBe(false);
      expect(
        assigned.isReadOnlyTool?.({ tool: CALL_TOOL, arguments: { name: sharedDisplayName, arguments: {} } }),
      ).toBe(false);

      await assigned.execute({
        tool: legacyRead,
        arguments: { owner: "acme", repo: "app" },
      }, "planning");
      expect(executeTool).toHaveBeenLastCalledWith(
        expect.objectContaining({
          tool: readGatewayName,
          parameters: { owner: "acme", repo: "app" },
        }),
      );

      await expect(
        assigned.execute({
          tool: legacyWrite,
          arguments: { owner: "acme", repo: "app" },
        }, "planning"),
      ).rejects.toThrow("paperclip_runner_tool_mode_denied");

      await expect(
        assigned.execute({
          tool: legacyWrite,
          arguments: { owner: "acme", repo: "app" },
        }, "ask"),
      ).rejects.toThrow("paperclip_runner_tool_mode_denied");

      await assigned.execute({
        tool: legacyWrite,
        arguments: { owner: "acme", repo: "app" },
      }, "standard");
      expect(executeTool).toHaveBeenLastCalledWith(
        expect.objectContaining({
          tool: writeGatewayName,
          parameters: { owner: "acme", repo: "app" },
        }),
      );
    } finally {
      assigned.close();
    }
  });

  it("fails closed on ambiguous legacy direct name collisions while preserving current names", () => {
    const entries = new Map<string, { legacy: string }>([
      ["app_tool_a_000000000001", { legacy: "app_legacy_shared_000000000000" }],
      ["app_tool_b_000000000002", { legacy: "app_legacy_shared_000000000000" }],
      ["app_tool_c_000000000003", { legacy: "app_legacy_unique_000000000003" }],
      ["app_tool_d_000000000004", { legacy: "app_tool_c_000000000003" }],
    ]);
    const legacyIndex = buildLegacyDirectNameIndex(entries, (entry) => entry.legacy);
    expect(resolveDirectToolName("app_legacy_shared_000000000000", entries, legacyIndex)).toBeUndefined();
    expect(resolveDirectToolName("app_legacy_unique_000000000003", entries, legacyIndex)).toBe("app_tool_c_000000000003");
    expect(resolveDirectToolName("app_tool_c_000000000003", entries, legacyIndex)).toBe("app_tool_c_000000000003");
    expect(resolveDirectToolName("app_unknown_000000000009", entries, legacyIndex)).toBeUndefined();
  });

  it("resolves legacy direct app tool names in createLiveAssignedMcpTools without advertising them", async () => {
    const connectionId = "00000000-0000-4000-8000-000000000201";
    const readEntryId = "00000000-0000-4000-8000-000000000202";
    const writeEntryId = "00000000-0000-4000-8000-000000000203";
    const readGatewayName = "mcp.app-gallery-github-a1b2c3d4:get_pull_request_files";
    const writeGatewayName = "mcp.app-gallery-github-a1b2c3d4:create_pull_request";
    const digest = "abcdef0123456789".repeat(4);

    vi.spyOn(directCandidates, "readDirectToolCandidates").mockResolvedValue([
      { connectionId, catalogEntryId: readEntryId, toolName: readGatewayName },
      { connectionId, catalogEntryId: writeEntryId, toolName: writeGatewayName },
    ]);
    const executeTool = vi.fn().mockResolvedValue({ status: "completed", result: { ok: true } });
    const gateway = {
      createSession: vi.fn(async () => ({
        id: "sess-live-legacy",
        token: "tok-live-legacy",
        expiresAt: new Date(Date.now() + 60_000),
      })),
      revokeSession: vi.fn(async () => undefined),
      resolveRunTools: vi.fn(async () => [
        {
          catalogEntryId: readEntryId,
          connectionId,
          name: readGatewayName,
          displayName: "Get Pull Request Files",
          description: "Read changed files",
          operationDigest: digest,
          ref: "ref-read",
          risk: "read" as const,
          parametersSchema: { type: "object", properties: { owner: { type: "string" } } },
        },
        {
          catalogEntryId: writeEntryId,
          connectionId,
          name: writeGatewayName,
          displayName: "Create Pull Request",
          description: "Open a pull request",
          operationDigest: digest,
          ref: "ref-write",
          risk: "write" as const,
          parametersSchema: { type: "object", properties: { owner: { type: "string" } } },
        },
      ]),
      executeTool,
    } as unknown as ToolGatewayService;

    const live = createLiveAssignedMcpTools({
      db: {} as Db,
      binding: {
        companyId: "00000000-0000-4000-8000-000000000210",
        agentId: "00000000-0000-4000-8000-000000000211",
        issueId: "00000000-0000-4000-8000-000000000212",
        runId: "00000000-0000-4000-8000-000000000213",
      },
      gateway,
      budget: { toolCatalog: { maxOperations: 8 }, reservedRunAttachBytes: 0 },
    });

    try {
      await live.prepareDirectTools!([{ name: "paperclip_finish", description: "Finish", inputSchema: { type: "object" } }]);

      const currentRead = directAppToolName(assignedToolName(readGatewayName), digest);
      const currentWrite = directAppToolName(assignedToolName(writeGatewayName), digest);
      const legacyRead = legacyDirectAppToolName(readGatewayName, digest);
      const legacyWrite = legacyDirectAppToolName(writeGatewayName, digest);

      expect(legacyRead).not.toBe(currentRead);
      expect(legacyRead.length).toBeGreaterThan(ASSIGNED_TOOL_NAME_MAX_LENGTH);
      expect(live.directToolNames).toEqual([currentRead, currentWrite]);
      expect(live.definitions().map((def) => String(def.name))).not.toContain(legacyRead);

      expect(live.has(legacyRead)).toBe(true);
      expect(live.has(legacyWrite)).toBe(true);
      expect(live.has(readGatewayName)).toBe(false);

      expect(live.isReadOnlyTool?.({ tool: legacyRead, arguments: {} })).toBe(true);
      expect(live.isReadOnlyTool?.({ tool: legacyWrite, arguments: {} })).toBe(false);
      await expect(live.isReadOnlyCall?.({ tool: legacyRead, arguments: {} })).resolves.toBe(true);
      await expect(live.isReadOnlyCall?.({ tool: legacyWrite, arguments: {} })).resolves.toBe(false);

      await live.execute({ tool: legacyRead, arguments: { owner: "acme" } });
      expect(executeTool).toHaveBeenLastCalledWith(
        expect.objectContaining({
          tool: readGatewayName,
          parameters: { owner: "acme" },
          runTarget: expect.objectContaining({ ref: "ref-read" }),
        }),
      );

      live.deferDirectTools!();
      expect(live.has(legacyRead)).toBe(false);
      expect(live.isReadOnlyTool?.({ tool: legacyRead, arguments: {} })).toBe(false);
    } finally {
      live.close?.();
    }
  });

  it("preserves readable gallery slugs adjacent to action names for UUID-suffixed connections", () => {
    const operationDigest = "abcdef0123456789".repeat(4);
    const railwayFirst = "mcp.app-gallery-railway-11111111-2222-4333-8444-555555555555-a1b2c3d4:get-logs";
    const railwaySecond = "mcp.app-gallery-railway-aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee-98765432:get-logs";
    const railwayAppTransport = "app.app-gallery-railway-11111111-2222-4333-8444-555555555555-a1b2c3d4:get-logs";
    const mem0 = "mcp.app-gallery-mem0-11111111-2222-4333-8444-555555555555-a1b2c3d4:add-memory";
    const browserUseTruncatedUuid =
      "app.app-gallery-browser-use-cloud-11111111-2222-4333-8444-5555555555-a1b2c3d4:run-task";
    const emptyGallerySlug = "mcp.app-gallery--a1b2c3d4:get-logs";
    const uuidOnlyGallerySlug = "mcp.app-gallery-11111111-2222-4333-8444-555555555555-a1b2c3d4:get-logs";

    const railwayFirstAssigned = assignedToolName(railwayFirst);
    const railwaySecondAssigned = assignedToolName(railwaySecond);
    const railwayAppAssigned = assignedToolName(railwayAppTransport);
    const mem0Assigned = assignedToolName(mem0);
    const browserUseAssigned = assignedToolName(browserUseTruncatedUuid);

    const railwayFirstDirect = directAppToolName(railwayFirstAssigned, operationDigest);
    const railwaySecondDirect = directAppToolName(railwaySecondAssigned, operationDigest);
    const railwayAppDirect = directAppToolName(railwayAppAssigned, operationDigest);
    const mem0Direct = directAppToolName(mem0Assigned, operationDigest);
    const browserUseDirect = directAppToolName(browserUseAssigned, operationDigest);

    expect(railwayFirstAssigned).toMatch(/^app_railway_get_logs_[0-9a-f]{12}$/);
    expect(railwaySecondAssigned).toMatch(/^app_railway_get_logs_[0-9a-f]{12}$/);
    expect(railwayAppAssigned).toMatch(/^app_railway_get_logs_[0-9a-f]{12}$/);
    expect(mem0Assigned).toMatch(/^app_mem0_add_memory_[0-9a-f]{12}$/);
    expect(browserUseAssigned).toMatch(/^app_browser_use_cloud_run_task_[0-9a-f]{12}$/);

    expect(railwayFirstDirect).toContain("_railway_get_logs_");
    expect(railwaySecondDirect).toContain("_railway_get_logs_");
    expect(railwayAppDirect).toContain("_railway_get_logs_");
    expect(mem0Direct).toContain("_mem0_add_memory_");

    expect(railwayFirstAssigned).not.toBe(railwaySecondAssigned);
    expect(railwayFirstDirect).not.toBe(railwaySecondDirect);
    expect(railwayFirstAssigned).not.toBe(railwayAppAssigned);
    expect(railwayFirstDirect).not.toBe(railwayAppDirect);

    expect(nativeAppToolDigest(railwayFirstAssigned)).toMatch(/^[0-9a-f]{12}$/);
    expect(nativeAppToolDigest(railwayFirstDirect)).toBe(nativeAppToolDigest(railwayFirstAssigned));
    expect(nativeAppToolDigest(railwaySecondDirect)).toBe(nativeAppToolDigest(railwaySecondAssigned));
    expect(nativeAppToolDigest(railwayFirstDirect)).not.toBe(nativeAppToolDigest(railwaySecondDirect));

    expect(legacyAssignedToolName(railwayFirst)).toMatch(/^app_mcp_app_gallery_rail_get_logs_[0-9a-f]{12}$/);
    expect(legacyDirectAppToolName(railwayFirst, operationDigest)).toMatch(
      /^app_mcp_app_gallery_rail_get_logs_[0-9a-f]{12}_v[0-9a-f]{12}$/,
    );

    for (const gatewayName of [
      railwayFirst,
      railwaySecond,
      railwayAppTransport,
      mem0,
      browserUseTruncatedUuid,
      emptyGallerySlug,
      uuidOnlyGallerySlug,
    ]) {
      const assigned = assignedToolName(gatewayName);
      const direct = directAppToolName(assigned, operationDigest);
      expect(assigned.length, gatewayName).toBeLessThanOrEqual(ASSIGNED_TOOL_NAME_MAX_LENGTH);
      expect(`${ANTIGRAVITY_MCP_PREFIX}${assigned}`.length, gatewayName).toBeLessThanOrEqual(
        GEMINI_TOOL_NAME_MAX_LENGTH,
      );
      expect(direct.length, gatewayName).toBeLessThanOrEqual(ASSIGNED_TOOL_NAME_MAX_LENGTH);
      expect(`${ANTIGRAVITY_MCP_PREFIX}${direct}`.length, gatewayName).toBeLessThanOrEqual(
        GEMINI_TOOL_NAME_MAX_LENGTH,
      );
      expect(assigned, gatewayName).toMatch(/^app_[A-Za-z0-9_]+_[0-9a-f]{12}$/);
      expect(direct, gatewayName).toMatch(/^app_[A-Za-z0-9_]+_[0-9a-f]{12}_v[0-9a-f]{12}$/);
      expect(nativeAppToolDigest(direct), gatewayName).toBe(nativeAppToolDigest(assigned));
    }
  });
});
