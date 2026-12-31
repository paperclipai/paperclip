import { describe, expect, it } from "vitest";
import type { CompanyUserDirectoryEntry } from "../api/access";
import { buildCompanyUserProfileMap } from "./company-members";
import { humanAgentCreatorUserId, resolveAgentCreatorLabel, resolveAgentCreatorProfile } from "./agent-creator";

function member(
  principalId: string,
  name: string | null,
  email: string | null = null,
  image: string | null = null,
): CompanyUserDirectoryEntry {
  return { principalId, status: "active", membershipRole: null, user: { id: principalId, name, email, image } };
}

describe("agent creator label", () => {
  const alice = member("user-alice", "Alice");
  const bob = member("user-bob", null, "bob@example.com");
  const board = member("local-board", "Board");

  it("names the creator once more than one human shares the company", () => {
    expect(resolveAgentCreatorLabel("user-alice", [alice, bob])).toBe("Alice");
    expect(resolveAgentCreatorLabel("user-bob", [alice, bob])).toBe("bob@example.com");
  });

  it("stays hidden for a single human, even alongside the local Board principal", () => {
    expect(resolveAgentCreatorLabel("user-alice", [alice])).toBeNull();
    expect(resolveAgentCreatorLabel("user-alice", [alice, board])).toBeNull();
  });

  it("never shows the local Board principal or a missing creator", () => {
    expect(humanAgentCreatorUserId("local-board")).toBeNull();
    expect(resolveAgentCreatorLabel("local-board", [alice, bob, board])).toBeNull();
    expect(resolveAgentCreatorLabel(null, [alice, bob])).toBeNull();
    expect(resolveAgentCreatorLabel("user-alice", undefined)).toBeNull();
  });

  it("labels a creator who is no longer an active member", () => {
    expect(resolveAgentCreatorLabel("user-carol", [alice, bob])).toBe("Former member");
  });
});

describe("resolveAgentCreatorProfile", () => {
  const alice = member("user-alice", "Alice", "alice@example.com", "/api/assets/avatar-alice/content");
  const bob = member("user-bob", null, "bob@example.com", null);
  const profiles = buildCompanyUserProfileMap([alice, bob]);

  it("returns name and avatar for an active member in the directory", () => {
    expect(resolveAgentCreatorProfile("user-alice", profiles, true)).toEqual({
      label: "Alice",
      avatarUrl: "/api/assets/avatar-alice/content",
    });
    expect(resolveAgentCreatorProfile("user-bob", profiles, true)).toEqual({
      label: "bob@example.com",
      avatarUrl: null,
    });
  });

  it("falls back to Local user for local-board when absent from directory", () => {
    expect(resolveAgentCreatorProfile("local-board", profiles, true)).toEqual({
      label: "Local user",
      avatarUrl: null,
    });
  });

  it("returns Former member only after the directory finishes loading", () => {
    expect(resolveAgentCreatorProfile("user-carol", profiles, false)).toBeNull();
    expect(resolveAgentCreatorProfile("user-carol", profiles, true)).toEqual({
      label: "Former member",
      avatarUrl: null,
      isFormerMember: true,
    });
  });

  it("returns null when createdByUserId is missing", () => {
    expect(resolveAgentCreatorProfile(null, profiles, true)).toBeNull();
    expect(resolveAgentCreatorProfile(undefined, profiles, true)).toBeNull();
  });
});
