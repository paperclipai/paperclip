import { describe, expect, it, vi } from "vitest";
import type { TelemetryClient } from "./client.js";
import {
  trackSkillAgentSynced,
  trackSkillCatalogInstalled,
  trackSkillCatalogViewed,
  trackSkillCreated,
  trackSkillDeleted,
  trackSkillForked,
  trackSkillSearched,
  trackSkillSourceAction,
  trackSkillStudioAction,
  trackSkillUpdated,
  trackSkillUsed,
} from "./events.js";
import { EVENT_RETENTION_CLASS } from "./retention.js";

function makeClient() {
  const track = vi.fn();
  return {
    client: { track } as unknown as TelemetryClient,
    track,
  };
}

describe("skills telemetry helpers", () => {
  it("emits skill.catalog_viewed with required and optional dimensions", () => {
    const { client, track } = makeClient();
    trackSkillCatalogViewed(client, {
      actorKind: "user",
      catalogKind: "bundled",
      catalogSkillSlug: "doc-maintenance",
      catalogCategory: "docs",
      viewKind: "detail",
    });
    expect(track).toHaveBeenCalledWith("skill.catalog_viewed", {
      actor_kind: "user",
      catalog_kind: "bundled",
      catalog_skill_slug: "doc-maintenance",
      catalog_category: "docs",
      view_kind: "detail",
    });
  });

  it("emits skill.catalog_installed with is_update and omits absent category", () => {
    const { client, track } = makeClient();
    trackSkillCatalogInstalled(client, {
      actorKind: "user",
      catalogKind: "optional",
      catalogSkillSlug: "browser-use",
      isUpdate: true,
      catalogCategory: null,
    });
    expect(track).toHaveBeenCalledWith("skill.catalog_installed", {
      actor_kind: "user",
      catalog_kind: "optional",
      catalog_skill_slug: "browser-use",
      is_update: true,
    });
  });

  it("emits skill.created, skill.updated, skill.forked, and skill.deleted with privacy-safe optional slug", () => {
    const { client, track } = makeClient();
    trackSkillCreated(client, { actorKind: "user", sourceType: "managed", fileCount: 2 });
    trackSkillUpdated(client, {
      actorKind: "agent",
      changeKind: "file_saved",
      sourceType: "managed",
      catalogSkillSlug: null,
    });
    trackSkillForked(client, {
      actorKind: "user",
      sourceType: "catalog",
      catalogSkillSlug: "doc-maintenance",
    });
    trackSkillDeleted(client, {
      actorKind: "user",
      sourceType: "managed",
    });

    expect(track).toHaveBeenNthCalledWith(1, "skill.created", {
      actor_kind: "user",
      source_type: "managed",
      file_count: 2,
    });
    expect(track).toHaveBeenNthCalledWith(2, "skill.updated", {
      actor_kind: "agent",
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
  });

  it("emits skill.searched, skill.agent_synced, skill.studio_action, skill.source_action, and skill.used", () => {
    const { client, track } = makeClient();
    trackSkillSearched(client, {
      actorKind: "agent",
      surface: "agent_tool",
      hasQuery: true,
      hasCategoryFilter: false,
      resultCount: 3,
    });
    trackSkillAgentSynced(client, {
      actorKind: "user",
      assignedCount: 4,
      addedCount: 2,
      removedCount: 1,
      pinnedCount: 1,
    });
    trackSkillStudioAction(client, {
      actorKind: "user",
      action: "test_run_created",
      sourceType: "managed",
    });
    trackSkillSourceAction(client, {
      actorKind: "user",
      action: "source_connected",
      skillCount: 5,
    });
    trackSkillUsed(client, {
      action: "read_assigned",
      sourceType: "catalog",
      catalogSkillSlug: "issue-triage",
    });

    expect(track).toHaveBeenNthCalledWith(1, "skill.searched", {
      actor_kind: "agent",
      surface: "agent_tool",
      has_query: true,
      has_category_filter: false,
      result_count: 3,
    });
    expect(track).toHaveBeenNthCalledWith(2, "skill.agent_synced", {
      actor_kind: "user",
      assigned_count: 4,
      added_count: 2,
      removed_count: 1,
      pinned_count: 1,
    });
    expect(track).toHaveBeenNthCalledWith(3, "skill.studio_action", {
      actor_kind: "user",
      action: "test_run_created",
      source_type: "managed",
    });
    expect(track).toHaveBeenNthCalledWith(4, "skill.source_action", {
      actor_kind: "user",
      action: "source_connected",
      skill_count: 5,
    });
    expect(track).toHaveBeenNthCalledWith(5, "skill.used", {
      action: "read_assigned",
      source_type: "catalog",
      catalog_skill_slug: "issue-triage",
    });
  });

  it("registers all 11 skills events under operational_enum_count retention", () => {
    for (const eventName of [
      "skill.catalog_viewed",
      "skill.catalog_installed",
      "skill.created",
      "skill.updated",
      "skill.forked",
      "skill.deleted",
      "skill.searched",
      "skill.agent_synced",
      "skill.studio_action",
      "skill.source_action",
      "skill.used",
    ]) {
      expect(EVENT_RETENTION_CLASS[eventName]).toBe("operational_enum_count");
    }
  });
});
