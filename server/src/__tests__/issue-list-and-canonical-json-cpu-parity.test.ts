import { describe, expect, it } from "vitest";
import { assembleIssueListRows, attachIssueLabels } from "../services/issues.js";
import { nativeSessionCanonicalJson } from "../services/native-runtime/native-session-executor.js";

function referenceCanonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(referenceCanonicalJson).join(",")}]`;
  if (value && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>).sort(
      ([left], [right]) => left.localeCompare(right),
    );
    return `{${entries.map(([key, entry]) => `${JSON.stringify(key)}:${referenceCanonicalJson(entry)}`).join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

function seededRandom(seed: number) {
  let state = seed >>> 0;
  return () => {
    state = (state * 1664525 + 1013904223) >>> 0;
    return state / 0x100000000;
  };
}

const KEY_POOL = ["a", "B", "b", "Zeta", "zeta", "éclair", "eclair", "_x", "10", "2", "émoji🚀", "ä", "A", "key-1", "Key_1", ""];

function randomValue(random: () => number, depth: number): unknown {
  const pick = random();
  if (depth > 3 || pick < 0.35) {
    const leaf = Math.floor(random() * 8);
    return [null, true, false, 0, -1.5, "text\u2028\"quoted\"", undefined, Number.NaN][leaf];
  }
  if (pick < 0.6) {
    const length = Math.floor(random() * 5);
    const array: unknown[] = [];
    for (let index = 0; index < length; index += 1) array.push(randomValue(random, depth + 1));
    if (random() < 0.2) array.length += 2;
    return array;
  }
  const record: Record<string, unknown> = {};
  const size = Math.floor(random() * 6);
  for (let index = 0; index < size; index += 1) {
    record[KEY_POOL[Math.floor(random() * KEY_POOL.length)]!] = randomValue(random, depth + 1);
  }
  return record;
}

function makeRow(overrides: Record<string, unknown> = {}) {
  const now = new Date("2026-01-01T00:00:00Z");
  return {
    id: "issue-1",
    companyId: "company-1",
    title: "Title",
    description: null,
    status: "todo",
    priority: "medium",
    executionRunId: null,
    kvLabels: {},
    createdByUserId: null,
    assigneeUserId: null,
    createdAt: now,
    updatedAt: now,
    claimTokenHash: null,
    ...overrides,
  } as any;
}

function assembleOne(row: any, contextUserId?: string) {
  return assembleIssueListRows({
    pageRows: [row],
    labelsByIssueId: new Map(),
    runMap: new Map(),
    statsByIssueId: new Map(),
    lastActivityByIssueId: new Map(),
    archiveByIssueId: new Map(),
    activeArchiveIds: null,
    includeBlockedBy: false,
    blockedByMap: new Map(),
    blockerAttentionByIssueId: new Map(),
    reviewAttentionByIssueId: new Map(),
    includeBlockedInboxAttention: false,
    blockedInboxAttentionByIssueId: new Map(),
    includeLiveDescendantSummary: false,
    liveDescendantCountByIssueId: new Map(),
    contextUserId,
    descriptionsDecoded: true,
  })[0] as unknown as Record<string, unknown>;
}

describe("native session canonical JSON", () => {
  it("matches the localeCompare reference byte for byte on randomized nested values", () => {
    const random = seededRandom(20261215);
    for (let iteration = 0; iteration < 2_000; iteration += 1) {
      const value = randomValue(random, 0);
      expect(nativeSessionCanonicalJson(value)).toBe(referenceCanonicalJson(value));
    }
  });

  it("keeps sparse array holes, undefined members, and locale key order", () => {
    const sparse: unknown[] = [1];
    sparse.length = 3;
    sparse[2] = undefined;
    const value = { b: sparse, B: { z: 1, a: undefined }, a: [undefined, null] };
    expect(nativeSessionCanonicalJson(value)).toBe(referenceCanonicalJson(value));
    expect(nativeSessionCanonicalJson(value)).toBe('{"a":[null,null],"b":[1,,null],"B":{"a":null,"z":1}}');
  });
});

describe("issue list row copies", () => {
  it("removes claimTokenHash and keeps original key order with overridden columns in place", () => {
    const row = makeRow({ description: "stored", claimTokenHash: "secret" });
    const out = assembleOne(row);
    expect("claimTokenHash" in out).toBe(false);
    const { claimTokenHash: _hash, ...rest } = row;
    expect(Object.keys(out)).toEqual(Object.keys({
      ...rest,
      description: null,
      kvLabels: null,
      labels: null,
      labelIds: null,
      watchdog: null,
      activeRun: null,
      lastActivityAt: null,
      reviewAttention: null,
    }));
    expect(out.description).toBe("stored");
    expect(out.title).toBe("Title");
    expect(Object.getPrototypeOf(out)).toBe(Object.prototype);
  });

  it("keeps user context fields in the same order and does not mutate the input row", () => {
    const row = Object.freeze(makeRow({ createdByUserId: "user-1" }));
    const out = assembleOne(row, "user-1");
    expect(Object.keys(out).slice(-3)).toEqual(["myLastTouchAt", "lastExternalCommentAt", "isUnreadForMe"]);
    expect(row.claimTokenHash).toBeNull();
  });

  it("copies rows without claimTokenHash, null-prototype rows, and own __proto__ keys like a spread", () => {
    const { claimTokenHash: _hash, ...withoutClaim } = makeRow();
    expect(Object.keys(assembleOne(withoutClaim))).toContain("title");

    const nullPrototypeRow = Object.assign(Object.create(null), makeRow());
    const fromNull = assembleOne(nullPrototypeRow);
    expect(Object.getPrototypeOf(fromNull)).toBe(Object.prototype);
    expect("claimTokenHash" in fromNull).toBe(false);

    const protoRow = makeRow();
    Object.defineProperty(protoRow, "__proto__", { value: { injected: true }, enumerable: true, configurable: true, writable: true });
    const fromProto = assembleOne(protoRow);
    expect(Object.getPrototypeOf(fromProto)).toBe(Object.prototype);
    expect(Object.prototype.hasOwnProperty.call(fromProto, "__proto__")).toBe(true);
    expect((fromProto as { injected?: unknown }).injected).toBeUndefined();
  });

  it("attaches labels with the same key order as the previous spread", () => {
    const row = makeRow({ claimTokenHash: "secret" });
    const [out] = attachIssueLabels([row], new Map()) as unknown as Record<string, unknown>[];
    const { claimTokenHash: _hash, ...rest } = row;
    expect(Object.keys(out!)).toEqual(Object.keys({ ...rest, kvLabels: null, labels: null, labelIds: null, watchdog: null }));
    expect(out!.watchdog).toBeNull();
  });
});
