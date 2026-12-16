import { afterEach, describe, expect, it, vi } from "vitest";
import type { TelemetryClient } from "@paperclipai/shared/telemetry";

const mockGetTelemetryClient = vi.hoisted(() => vi.fn<() => TelemetryClient | null>());

vi.mock("../telemetry.js", () => ({
  getTelemetryClient: mockGetTelemetryClient,
}));

import {
  emitSkillAgentSynced,
  emitSkillCatalogInstalled,
  emitSkillCatalogViewed,
  emitSkillCreated,
  emitSkillDeleted,
  emitSkillForked,
  emitSkillSearched,
  emitSkillSourceAction,
  emitSkillStudioAction,
  emitSkillUpdated,
  emitSkillUsed,
  resolveFirstPartyCatalogSkillSlug,
} from "../services/skill-telemetry.js";

function makeClient() {
  const track = vi.fn();
  const client = { track } as unknown as TelemetryClient;
  mockGetTelemetryClient.mockReturnValue(client);
  return { client, track };
}

describe("skill-telemetry service", () => {
  afterEach(() => {
    vi.clearAllMocks();
  });

  describe("resolveFirstPartyCatalogSkillSlug privacy boundary", () => {
    it("returns the verified slug for a real @paperclipai/skills-catalog skill", () => {
      expect(
        resolveFirstPartyCatalogSkillSlug({
          sourceType: "catalog",
          key: "paperclipai/bundled/docs/doc-maintenance",
          metadata: { catalogId: "paperclipai:bundled:docs:doc-maintenance" },
        }),
      ).toBe("doc-maintenance");
    });

    it("returns the slug for a server-protected paperclip_bundled runtime skill", () => {
      expect(
        resolveFirstPartyCatalogSkillSlug({
          sourceType: "managed",
          key: "paperclipai/paperclip/paperclip-board",
          metadata: { sourceKind: "paperclip_bundled" },
        }),
      ).toBe("paperclip-board");
    });

    it("omits catalog_skill_slug for user-authored, private, local, github, url, skills_sh, and spoofed skills", () => {
      expect(
        resolveFirstPartyCatalogSkillSlug({
          sourceType: "managed",
          key: "acme/my-secret-playbook",
          metadata: {},
        }),
      ).toBeUndefined();

      expect(
        resolveFirstPartyCatalogSkillSlug({
          sourceType: "managed",
          key: "paperclipai/paperclip/spoofed-skill",
          metadata: { sourceKind: "user_authored" },
        }),
      ).toBeUndefined();

      expect(
        resolveFirstPartyCatalogSkillSlug({
          sourceType: "managed",
          key: "paperclipai/paperclip/private-customer-playbook",
          metadata: { sourceKind: "paperclip_bundled" },
        }),
      ).toBeUndefined();

      expect(
        resolveFirstPartyCatalogSkillSlug({
          sourceType: "catalog",
          key: "acme/fake-catalog-skill",
          metadata: { catalogId: "acme:fake:not-in-catalog" },
        }),
      ).toBeUndefined();

      expect(
        resolveFirstPartyCatalogSkillSlug({
          sourceType: "github",
          key: "acme/private-repo/secret-skill",
          metadata: { hostname: "github.com" },
        }),
      ).toBeUndefined();

      expect(
        resolveFirstPartyCatalogSkillSlug({
          sourceType: "local_path",
          key: "local/secret-skill",
          metadata: {},
        }),
      ).toBeUndefined();
    });
  });

  it("emits skill.catalog_installed and skill.catalog_viewed for verified catalog skills", () => {
    const { track } = makeClient();
    emitSkillCatalogViewed({
      actor: { actorType: "user" },
      catalogSkill: { slug: "doc-maintenance", kind: "bundled", category: "docs" },
      viewKind: "detail",
    });
    emitSkillCatalogInstalled({
      companyId: "company-1",
      actor: { actorType: "user" },
      catalogSkill: { slug: "doc-maintenance", kind: "bundled", category: "docs" },
      isUpdate: false,
    });

    expect(track).toHaveBeenNthCalledWith(1, "skill.catalog_viewed", {
      actor_kind: "user",
      catalog_kind: "bundled",
      catalog_skill_slug: "doc-maintenance",
      catalog_category: "docs",
      view_kind: "detail",
    });
    expect(track).toHaveBeenNthCalledWith(2, "skill.catalog_installed", {
      actor_kind: "user",
      catalog_kind: "bundled",
      catalog_skill_slug: "doc-maintenance",
      catalog_category: "docs",
      is_update: false,
    });
  });

  it("emits lifecycle, studio, source, sync, search, and usage events without leaking private names", () => {
    const { track } = makeClient();
    emitSkillCreated({ companyId: "c1", actor: { actorType: "user" }, sourceType: "managed", fileCount: 3 });
    emitSkillUpdated({
      companyId: "c1",
      actor: { actorType: "user" },
      changeKind: "file_saved",
      skill: { sourceType: "managed", key: "acme/my-private-skill", metadata: {} },
    });
    emitSkillForked({
      companyId: "c1",
      actor: { actorType: "user" },
      sourceSkill: {
        sourceType: "catalog",
        key: "paperclipai/bundled/docs/doc-maintenance",
        metadata: { catalogId: "paperclipai:bundled:docs:doc-maintenance" },
      },
    });
    emitSkillDeleted({
      companyId: "c1",
      actor: { actorType: "user" },
      skill: { sourceType: "managed", key: "acme/my-private-skill", metadata: {} },
    });
    emitSkillSearched({
      companyId: "c1",
      actor: { actorType: "agent" },
      surface: "agent_tool",
      hasQuery: true,
      hasCategoryFilter: false,
      resultCount: 2,
    });
    emitSkillAgentSynced({
      companyId: "c1",
      actor: { actorType: "user" },
      assignedCount: 3,
      addedCount: 1,
      removedCount: 0,
      pinnedCount: 2,
    });
    emitSkillStudioAction({
      companyId: "c1",
      actor: { actorType: "user" },
      action: "test_run_created",
      skill: { sourceType: "managed", key: "acme/private", metadata: {} },
    });
    emitSkillSourceAction({
      companyId: "c1",
      actor: { actorType: "user" },
      action: "source_connected",
      skillCount: 4,
    });
    emitSkillUsed({
      companyId: "c1",
      action: "read_assigned",
      skill: {
        sourceType: "catalog",
        key: "paperclipai/bundled/docs/doc-maintenance",
        metadata: { catalogId: "paperclipai:bundled:docs:doc-maintenance" },
      },
    });

    expect(track).toHaveBeenNthCalledWith(1, "skill.created", {
      actor_kind: "user",
      source_type: "managed",
      file_count: 3,
    });
    expect(track).toHaveBeenNthCalledWith(2, "skill.updated", {
      actor_kind: "user",
      change_kind: "file_saved",
      source_type: "managed",
    });
    expect(track).toHaveBeenNthCalledWith(3, "skill.forked", {
      actor_kind: "user",
      source_type: "catalog",
      catalog_skill_slug: "doc-maintenance",
    });
    expect(track).toHaveBeenNthCalledWith(4, "skill.deleted", {
      actor_kind: "user",
      source_type: "managed",
    });
    expect(track).toHaveBeenNthCalledWith(5, "skill.searched", {
      actor_kind: "agent",
      surface: "agent_tool",
      has_query: true,
      has_category_filter: false,
      result_count: 2,
    });
    expect(track).toHaveBeenNthCalledWith(6, "skill.agent_synced", {
      actor_kind: "user",
      assigned_count: 3,
      added_count: 1,
      removed_count: 0,
      pinned_count: 2,
    });
    expect(track).toHaveBeenNthCalledWith(7, "skill.studio_action", {
      actor_kind: "user",
      action: "test_run_created",
      source_type: "managed",
    });
    expect(track).toHaveBeenNthCalledWith(8, "skill.source_action", {
      actor_kind: "user",
      action: "source_connected",
      skill_count: 4,
    });
    expect(track).toHaveBeenNthCalledWith(9, "skill.used", {
      action: "read_assigned",
      source_type: "catalog",
      catalog_skill_slug: "doc-maintenance",
    });
  });

  it("is a safe no-op when telemetry client is disabled", () => {
    mockGetTelemetryClient.mockReturnValue(null);
    expect(() => {
      emitSkillCreated({ companyId: "c1", actor: { actorType: "user" }, sourceType: "managed" });
      emitSkillUsed({ companyId: "c1", action: "list_assigned", sourceTypeOverride: "unknown", skillCount: 0 });
    }).not.toThrow();
  });
});
