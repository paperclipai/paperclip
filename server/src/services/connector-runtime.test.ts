import { mkdtemp, readFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Db } from "@paperclipai/db";
import { readPaperclipSkillSyncPreference } from "@paperclipai/adapter-utils/server-utils";
import { canonicalNativeRuntimeContextDigest, parseNativeRuntimeContext } from "../vendor/paperclip-runner/index.js";
import { deliveredConnectionInstructions } from "./connection-instructions.js";
import { nativeRuntimeContextFixture } from "./native-runtime/runtime-context.test-fixture.js";
import { removeRuntimeAssetTree } from "./native-runtime/runtime-asset-retention.js";
import { annotateConnectorSkills, applyConnectorSkills, resolveConnectorAssignments, withConnectorResources, type ConnectorAssignment } from "./connector-runtime.js";

const resolvers = vi.hoisted(() => ({
  browser: vi.fn(), speko: vi.fn(), slack: vi.fn(), teams: vi.fn(), discord: vi.fn(), inboxes: vi.fn(),
}));
const mockMaterializeAsset = vi.hoisted(() => vi.fn());
vi.mock("./native-runtime/assigned-mcp-tools.js", () => ({ getAssignedMcpGateway: () => ({ browserUseResources: resolvers.browser }) }));
vi.mock("./voice/speko-agent-tools.js", () => ({ spekoAssignedResources: resolvers.speko }));
vi.mock("./connectors/slack.js", () => ({ slackAssignedResource: resolvers.slack, executeGovernedSlackTool: vi.fn() }));
vi.mock("./connectors/microsoft-teams.js", () => ({ microsoftTeamsAssignedResource: resolvers.teams, executeGovernedMicrosoftTeamsTool: vi.fn() }));
vi.mock("./connectors/discord.js", () => ({ discordAssignedResource: resolvers.discord, executeGovernedDiscordTool: vi.fn() }));
vi.mock("./email-channels.js", () => ({ emailChannelService: () => ({ assignedInboxes: resolvers.inboxes }) }));
vi.mock("./native-runtime/runtime-context.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./native-runtime/runtime-context.js")>();
  return {
    ...actual,
    materializeAsset: mockMaterializeAsset.mockImplementation(actual.materializeAsset),
  };
});

afterEach(() => vi.resetAllMocks());

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

describe("connector assignment preparation", () => {
  it("starts independent resolvers together and retains connector order", async () => {
    const pending = Array.from({ length: 6 }, () => deferred<Array<{ id: string; label: string; connectionId: string; address: string }>>());
    Object.values(resolvers).forEach((resolver, i) => resolver.mockReturnValue(pending[i].promise));
    const assignments = resolveConnectorAssignments({} as Db, { companyId: "company", agentId: "agent" });
    await vi.waitFor(() => Object.values(resolvers).forEach(resolver => expect(resolver).toHaveBeenCalledOnce()));
    for (const i of [5, 4, 3, 2, 1, 0]) pending[i].resolve([{ id: `resource-${i}`, connectionId: `connection-${i}`, label: "Resource", address: "inbox@example.com" }]);
    expect((await assignments).map(assignment => assignment.key)).toEqual(["browser-use-cloud", "speko", "slack", "microsoft-teams", "discord", "agentmail"]);
  });

  it("settles outstanding resolution before propagating a failed connector", async () => {
    const slack = deferred<[]>();
    resolvers.browser.mockResolvedValue([]);
    resolvers.speko.mockRejectedValue(new Error("Speko unavailable"));
    resolvers.slack.mockReturnValue(slack.promise);
    resolvers.teams.mockResolvedValue([]);
    resolvers.discord.mockResolvedValue([]);
    resolvers.inboxes.mockResolvedValue([]);
    let settled = false;
    const assignments = resolveConnectorAssignments({} as Db, { companyId: "company", agentId: "agent" });
    const result = expect(assignments).rejects.toThrow("Speko unavailable").finally(() => { settled = true; });
    await vi.waitFor(() => expect(resolvers.slack).toHaveBeenCalledOnce());
    expect(settled).toBe(false);
    slack.resolve([]);
    await result;
  });

  it("coalesces concurrent calls for the same (db, companyId, agentId, issueId, runId) and cleans up after settle", async () => {
    const sharedDb = {} as Db;
    const pending = Array.from({ length: 6 }, () => deferred<Array<{ id: string; label: string; connectionId: string; address: string }>>());
    Object.values(resolvers).forEach((resolver, i) => resolver.mockReturnValueOnce(pending[i].promise));

    const first = resolveConnectorAssignments(sharedDb, { companyId: "company-1", agentId: "agent-1" });
    const second = resolveConnectorAssignments(sharedDb, { companyId: "company-1", agentId: "agent-1" });

    await vi.waitFor(() => Object.values(resolvers).forEach((resolver) => expect(resolver).toHaveBeenCalledTimes(1)));
    pending.forEach((gate, i) =>
      gate.resolve(i === 2 ? [{ id: "slack-1", connectionId: "conn-1", label: "#eng", address: "" }] : []),
    );

    const [a, b] = await Promise.all([first, second]);
    expect(a.map((item) => item.key)).toEqual(["slack"]);
    expect(b).toEqual(a);

    // Separate issueId must not share the unscoped in-flight key, and settled calls run fresh
    Object.values(resolvers).forEach((resolver) => resolver.mockResolvedValue([]));
    await Promise.all([
      resolveConnectorAssignments(sharedDb, { companyId: "company-1", agentId: "agent-1" }),
      resolveConnectorAssignments(sharedDb, { companyId: "company-1", agentId: "agent-1", issueId: "issue-1" }),
    ]);
    expect(resolvers.slack).toHaveBeenCalledTimes(3);
  });
});

describe("connector skill delivery", () => {
  const slackAssignment: ConnectorAssignment = {
    key: "slack",
    label: "Slack",
    skillKey: "paperclipai/paperclip/slack",
    resources: [{ id: "conn-1", label: "#eng-alerts", connectionId: "conn-1" }],
    tools: [{ name: "slack_post_message", description: "Post a message", inputSchema: {} }],
  };

  it("skips materializeAsset disk writes when materialize is false while preserving snapshot parity", async () => {
    const baseEntries = [
      { key: "paperclipai/paperclip/paperclip", runtimeName: "paperclip", source: "/tmp/paperclip", sourceStatus: "available" as const },
      { key: "paperclipai/paperclip/slack", runtimeName: "slack", source: "/tmp/stale-slack", sourceStatus: "available" as const },
    ];
    const readOnly = await applyConnectorSkills(
      { paperclipSkillSync: { desiredSkills: ["paperclipai/paperclip/paperclip", "paperclipai/paperclip/slack"] } },
      baseEntries,
      [slackAssignment],
      { materialize: false },
    );

    expect(mockMaterializeAsset).not.toHaveBeenCalled();
    expect(readOnly.paperclipRuntimeSkills).toEqual([
      { key: "paperclipai/paperclip/paperclip", runtimeName: "paperclip", source: "/tmp/paperclip", sourceStatus: "available" },
      {
        key: "paperclipai/paperclip/slack",
        runtimeName: "slack",
        source: "connector://slack",
        sourceStatus: "available",
      },
    ]);
    expect(readPaperclipSkillSyncPreference(readOnly).desiredSkills).toEqual([
      "paperclipai/paperclip/paperclip",
      "paperclipai/paperclip/slack",
    ]);

    const annotated = annotateConnectorSkills(
      {
        adapterType: "codex_local",
        supported: true,
        mode: "ephemeral",
        desiredSkills: ["paperclipai/paperclip/paperclip", "paperclipai/paperclip/slack"],
        entries: readOnly.paperclipRuntimeSkills.map((entry) => ({
          key: entry.key,
          runtimeName: entry.runtimeName,
          desired: true,
          managed: true,
          state: "configured" as const,
          sourcePath: entry.source,
          targetPath: null,
        })),
        warnings: [],
      },
      [slackAssignment],
    );
    const slackEntry = annotated.entries.find((entry) => entry.key === "paperclipai/paperclip/slack");
    expect(slackEntry).toMatchObject({
      key: "paperclipai/paperclip/slack",
      runtimeName: "slack",
      desired: true,
      state: "configured",
      readOnly: true,
      originLabel: "Slack assignment",
    });
  });

  it("shares static files across simultaneous assignments and keeps session identity scoped to each run", async () => {
    const home = await mkdtemp(join(tmpdir(), "connector-delivery-"));
    vi.stubEnv("PAPERCLIP_HOME", home);
    try {
      const runtime = await vi.importActual<typeof import("./native-runtime/runtime-context.js")>("./native-runtime/runtime-context.js");
      mockMaterializeAsset.mockImplementation(runtime.materializeAsset);
      const prepare = async (assignment: ConnectorAssignment) => {
        const config = await applyConnectorSkills({}, [], [assignment]);
        const skills = await runtime.materializeSelectedSkills(config, config.paperclipRuntimeSkills, true);
        const guidance = { text: "## Connection instructions\n\nExisting app guidance.", digest: "prior" };
        const connectionInstructions = withConnectorResources(guidance, [assignment])!;
        const snapshot = { ...nativeRuntimeContextFixture(), skills, connectionInstructions };
        const context = parseNativeRuntimeContext({ ...snapshot, aggregateDigest: canonicalNativeRuntimeContextDigest(snapshot) });
        return { config, context, text: connectionInstructions.text, bundle: skills[0]!.bundle };
      };
      const other = { ...slackAssignment, resources: [{ id: "conn-2", label: "other", connectionId: "conn-2" }] };
      const [first, second] = await Promise.all([prepare(slackAssignment), prepare(other)]);
      expect(first.bundle).toEqual(second.bundle);
      expect(first.config.paperclipConnectorSkillDigest).not.toBe(second.config.paperclipConnectorSkillDigest);
      expect(first.context.aggregateDigest).not.toBe(second.context.aggregateDigest);
      expect(first.text).toContain("conn-1");
      expect(first.text).not.toContain("conn-2");
      expect(second.text).not.toContain("conn-1");
      expect(deliveredConnectionInstructions(first.text, "Existing app guidance.")).toBe(true);
      expect(withConnectorResources(null, [])).toBeNull();
      const markdown = await readFile(join(first.bundle.rootPath, "SKILL.md"), "utf8");
      expect(markdown).not.toContain("conn-1");
      expect(markdown).not.toContain("conn-2");
      expect(JSON.parse(await readFile(join(first.bundle.rootPath, "TOOLS.json"), "utf8"))).toEqual(slackAssignment.tools);

      await removeRuntimeAssetTree(first.bundle.rootPath);
      const repaired = await prepare(slackAssignment);
      expect(repaired.context).toEqual(first.context);
      expect(repaired.config.paperclipConnectorSkillDigest).toBe(first.config.paperclipConnectorSkillDigest);
      expect(await readFile(join(repaired.bundle.rootPath, "SKILL.md"), "utf8")).toBe(markdown);
      const changed = await prepare({ ...slackAssignment, tools: [] });
      expect(changed.bundle.digest).not.toBe(first.bundle.digest);
      expect(changed.config.paperclipConnectorSkillDigest).not.toBe(first.config.paperclipConnectorSkillDigest);
    } finally {
      vi.unstubAllEnvs();
      await removeRuntimeAssetTree(home);
    }
  });
});
