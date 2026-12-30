import type { Agent, AiConnectionList } from "@paperclipai/shared";
import { describe, expect, it } from "vitest";
import type { CompanyUserDirectoryEntry } from "@/api/access";
import {
  buildAgentRosterIndex,
  countActiveAgentRosterFilters,
  emptyAgentRosterFilters,
  matchesAgentRosterFilters,
  normalizeAgentRosterFilters,
  searchAgentRosterFilterOptions,
  toggleAgentRosterFilterValue,
} from "./agent-roster-filters";

const connectionId = "11111111-1111-4111-8111-111111111111";
const otherConnectionId = "22222222-2222-4222-8222-222222222222";
const grantId = "33333333-3333-4333-8333-333333333333";
const agent = (id: string, overrides: Partial<Agent> = {}) => ({
  id, status: "idle", adapterType: "codex_local", adapterConfig: {}, runtimeConfig: {}, createdByUserId: "user-alice", ...overrides,
}) as Agent;
const binding = (id = connectionId) => ({ provider: "openai", method: "api_key", mode: "shared", connectionId: id, grantId } as const);
const member = (
  principalId: string,
  name: string | null,
  email: string | null = null,
  image: string | null = null,
): CompanyUserDirectoryEntry => ({
  principalId,
  status: "active",
  membershipRole: "member",
  user: { id: principalId, name, email, image },
});

describe("agent roster filters", () => {
  it("intersects all five multiselect filters and supports OR within a field", () => {
    const agents = [
      agent("match", { adapterType: "paperclip_runner", adapterConfig: { provider: "codex", model: " custom-model " }, runtimeConfig: { aiConnection: binding() }, createdByUserId: "user-alice" }),
      agent("other-connection", { adapterConfig: { model: "custom-model" }, runtimeConfig: { aiConnection: binding(otherConnectionId) }, createdByUserId: "user-alice" }),
      agent("other-model", { adapterConfig: { model: "another-model" }, runtimeConfig: { aiConnection: binding() }, createdByUserId: "user-alice" }),
      agent("other-status", { status: "paused", adapterConfig: { model: "custom-model" }, runtimeConfig: { aiConnection: binding() }, createdByUserId: "user-alice" }),
      agent("other-harness", { adapterType: "claude_local", adapterConfig: { model: "custom-model" }, runtimeConfig: { aiConnection: binding() }, createdByUserId: "user-alice" }),
      agent("other-creator", { adapterConfig: { model: "custom-model" }, runtimeConfig: { aiConnection: binding() }, createdByUserId: "user-bob" }),
    ];
    const accounts = { connections: [connectionId, otherConnectionId].map(id => ({ id, grantId, name: "Team" })) } as AiConnectionList;
    const users = [
      member("user-alice", "Alice Lovelace", "alice@example.com", "/api/assets/alice/content"),
      member("user-bob", "Bob Hopper", "bob@example.com", null),
    ];
    const { byAgentId, options } = buildAgentRosterIndex(agents, accounts, users);
    const filters = {
      model: ["model:custom-model"],
      harness: ["codex_local"],
      status: ["idle"],
      connection: [`connection:${connectionId}`],
      createdBy: ["user:user-alice"],
    };
    expect(agents.filter(a => matchesAgentRosterFilters(byAgentId.get(a.id), filters)).map(a => a.id)).toEqual(["match"]);
    expect(countActiveAgentRosterFilters(filters)).toBe(5);

    // Multiselect OR within status + createdBy
    const multiFilters = {
      ...filters,
      status: ["idle", "paused"],
      createdBy: ["user:user-alice", "user:user-bob"],
    };
    expect(agents.filter(a => matchesAgentRosterFilters(byAgentId.get(a.id), multiFilters)).map(a => a.id)).toEqual(["match", "other-status", "other-creator"]);
    expect(countActiveAgentRosterFilters(multiFilters)).toBe(7);

    expect(options.connection).toHaveLength(2);
    expect(options.connection.map(c => c.label)).toEqual(["Team (1)", "Team (2)"]);
    expect(byAgentId.get("match")?.connection.label).toBe("Team (1)");
    expect(byAgentId.get("other-model")?.connection.label).toBe("Team (1)");
    expect(options.model.map(m => m.label)).toEqual(["another-model", "custom-model"]);
    expect(options.createdBy).toEqual([
      { value: "user:user-alice", label: "Alice Lovelace", avatarUrl: "/api/assets/alice/content", searchText: "Alice Lovelace alice@example.com" },
      { value: "user:user-bob", label: "Bob Hopper", avatarUrl: null, searchText: "Bob Hopper bob@example.com" },
    ]);
    expect(agents.filter(a => matchesAgentRosterFilters(byAgentId.get(a.id), emptyAgentRosterFilters))).toEqual(agents);
  });

  it("represents defaults, pending setup, external agents, responsible defaults, pools, and creator fallbacks", () => {
    const agents = [
      agent("local", { createdByUserId: "local-board" }),
      agent("external", { adapterType: "http", createdByUserId: null }),
      agent("responsible", { runtimeConfig: { aiConnection: { mode: "responsible_user", provider: "openai", method: "subscription" } }, createdByUserId: "user-removed" }),
      agent("pool", { runtimeConfig: { aiConnection: { mode: "router", connectionId } }, createdByUserId: "user-alice" }),
      agent("pending", { status: "paused", adapterType: "process", pauseReason: "setup", createdByUserId: "user-alice", metadata: {
        setupAdapterPending: true, setupAdapterChoice: { adapterType: "paperclip_runner", runnerProvider: "antigravity", runner: "auto" },
      } }),
      agent("hidden", { status: "terminated", adapterConfig: { model: "hidden-model" } }),
      agent("approval", { status: "pending_approval" }),
    ];
    const users = [member("user-alice", "Alice", "alice@example.com", "/avatars/alice.png")];
    const { byAgentId, options } = buildAgentRosterIndex(agents, undefined, users);
    expect(byAgentId.get("pending")?.harness.value).toBe("antigravity_runtime");
    expect(byAgentId.get("pending")?.model.label).toBe("Not available yet");
    expect(options.connection.map(c => c.label)).toEqual(["Connection pool", "Local credentials", "Managed externally", "Not configured", "Responsible user's default"]);
    expect(options.model.map(m => m.label)).toEqual(["Harness default", "Not available yet"]);
    expect(options.createdBy.map(c => c.label)).toEqual(["Alice", "Former member", "Local user", "Unknown"]);
    expect(byAgentId.has("hidden")).toBe(false);
    expect(byAgentId.has("approval")).toBe(false);
    expect(options.status.map(s => s.value)).toEqual(["idle", "paused"]);
    expect(matchesAgentRosterFilters(byAgentId.get("local"), { ...emptyAgentRosterFilters, model: ["missing"] })).toBe(false);
  });

  it("searches options by label and searchText and toggles values idempotently", () => {
    const options = [
      { value: "user:1", label: "Alice Lovelace", searchText: "Alice Lovelace alice@paperclip.ai" },
      { value: "user:2", label: "Bob Hopper", searchText: "Bob Hopper bob@paperclip.ai" },
    ];
    expect(searchAgentRosterFilterOptions(options, "alice@").map(o => o.value)).toEqual(["user:1"]);
    expect(searchAgentRosterFilterOptions(options, "bob paperclip").map(o => o.value)).toEqual(["user:2"]);
    expect(searchAgentRosterFilterOptions(options, "   ")).toHaveLength(2);
    expect(toggleAgentRosterFilterValue(["a"], "b")).toEqual(["a", "b"]);
    expect(toggleAgentRosterFilterValue(["a", "b"], "a")).toEqual(["b"]);
  });

  it("preserves creator selection and matching rows when a creator becomes grouped as a former member after directory loads", () => {
    const agents = [
      agent("removed-a", { createdByUserId: "user-removed-1" }),
      agent("removed-b", { createdByUserId: "user-removed-2" }),
      agent("active", { createdByUserId: "user-alice" }),
    ];

    // While user directory is still loading (users === undefined), creators use user:<id>
    const loadingIndex = buildAgentRosterIndex(agents, undefined, undefined);
    expect(loadingIndex.options.createdBy.map(o => o.value)).toContain("user:user-removed-1");
    const selectedWhileLoading = {
      ...emptyAgentRosterFilters,
      createdBy: ["user:user-removed-1"],
    };
    expect(
      agents.filter(a => matchesAgentRosterFilters(loadingIndex.byAgentId.get(a.id), selectedWhileLoading)).map(a => a.id),
    ).toEqual(["removed-a"]);

    // Once user directory resolves, removed creators are grouped under "former"
    const loadedIndex = buildAgentRosterIndex(agents, undefined, [
      member("user-alice", "Alice Lovelace", "alice@example.com", null),
    ]);
    const normalized = normalizeAgentRosterFilters(selectedWhileLoading, loadedIndex.options);
    expect(normalized.createdBy).toEqual(["former"]);
    expect(countActiveAgentRosterFilters(normalized)).toBe(1);

    // Matching rows are preserved both before and after normalization
    expect(
      agents.filter(a => matchesAgentRosterFilters(loadedIndex.byAgentId.get(a.id), selectedWhileLoading)).map(a => a.id),
    ).toEqual(["removed-a", "removed-b"]);
    expect(
      agents.filter(a => matchesAgentRosterFilters(loadedIndex.byAgentId.get(a.id), normalized)).map(a => a.id),
    ).toEqual(["removed-a", "removed-b"]);

    // Multiple former creators selected while loading deduplicate to a single "former" entry
    const bothSelected = normalizeAgentRosterFilters(
      { ...emptyAgentRosterFilters, createdBy: ["user:user-removed-1", "user:user-removed-2", "user:user-alice"] },
      loadedIndex.options,
    );
    expect(bothSelected.createdBy).toEqual(["former", "user:user-alice"]);
  });

  it("indexes hundreds of connection names and users once for a large roster", () => {
    let connectionReads = 0;
    let userReads = 0;
    const id = (i: number) => `10000000-0000-4000-8000-${String(i).padStart(12, "0")}`;
    const connections = Array.from({ length: 500 }, (_, i) => ({ get id() {
      if (++connectionReads > 500) throw new Error("Connections were scanned for each agent");
      return id(i);
    }, grantId, name: `Account ${i}` }));
    const users = Array.from({ length: 200 }, (_, i) => {
      const uid = `user-${i}`;
      return {
        get principalId() {
          if (++userReads > 400) throw new Error("Users were scanned for each agent");
          return uid;
        },
        status: "active",
        membershipRole: "member",
        user: { id: uid, name: `User ${i}`, email: `user${i}@example.com`, image: null },
      } as CompanyUserDirectoryEntry;
    });
    const agents = Array.from({ length: 1000 }, (_, i) => agent(String(i), {
      runtimeConfig: { aiConnection: binding(id(i % 500)) },
      createdByUserId: `user-${i % 200}`,
    }));
    const { byAgentId } = buildAgentRosterIndex(agents, { connections } as AiConnectionList, users);
    expect(byAgentId.size).toBe(1000);
    expect(connectionReads).toBe(500);
    expect(userReads).toBeLessThanOrEqual(400);
  });

  it("displays a managed AI harness label and hides raw model/connection details in the roster", () => {
    const managedConnectionId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    const managedGrantId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
    const managedAgent = agent("managed", {
      adapterType: "opencode_local",
      adapterConfig: { model: "paperclip/default" },
      runtimeConfig: {
        aiConnection: {
          mode: "shared",
          provider: "openai",
          method: "api_key",
          connectionId: managedConnectionId,
          grantId: managedGrantId,
        },
      },
    });
    const { byAgentId } = buildAgentRosterIndex([managedAgent], {
      currentUserId: "user-1",
      canManageConnections: true,
      connections: [],
      pluginProviders: [
        {
          pluginKey: "fixture.managed-ai",
          slug: "ai-provider-managed",
          name: "Paperclip",
          description: "Managed AI",
          protocol: "chat",
          harnesses: ["opencode_local"],
          managedHarness: {
            baseHarness: "opencode_local",
            label: "Paperclip AI",
            hideFromPlugins: true,
            hideModelSelector: true,
            autoEnable: true,
          },
          managedConnection: {
            connectionId: managedConnectionId,
            grantId: managedGrantId,
            provider: "openai",
            method: "api_key",
          },
          available: true,
          defaultModel: "default",
          models: [{ id: "default", label: "Default" }],
        },
      ],
    });
    expect(byAgentId.get("managed")?.harness).toEqual({
      value: "ai_plugin:fixture.managed-ai",
      label: "Paperclip AI",
    });
    expect(byAgentId.get("managed")?.model).toEqual({
      value: "managed",
      label: "Managed",
    });
    expect(byAgentId.get("managed")?.connection).toEqual({
      value: "managed:fixture.managed-ai",
      label: "Managed",
    });
  });
});
