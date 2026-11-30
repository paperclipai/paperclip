import { describe, expect, it } from "vitest";
import type { Approval } from "@paperclipai/shared";
import { findApprovalsByShortId } from "./MarkdownApprovalLink";

function approvals(count: number): Approval[] {
  return Array.from({ length: count }, (_, i) => ({
    id: `${i.toString(16).padStart(8, "0")}-0000-4000-8000-000000000000`,
    companyId: "company-1",
  }) as Approval);
}

describe("findApprovalsByShortId", () => {
  it("resolves short IDs against hundreds of approvals by index, scanning the list once", () => {
    const list = approvals(500);
    let reads = 0;
    const counted = new Proxy(list, {
      get(target, prop, receiver) {
        if (prop === Symbol.iterator) reads += 1;
        return Reflect.get(target, prop, receiver);
      },
    });
    for (let i = 0; i < 200; i += 1) {
      const id = (i % 500).toString(16).padStart(8, "0");
      expect(findApprovalsByShortId(counted, id.toUpperCase())).toEqual([list[i % 500]]);
    }
    expect(reads).toBe(1);
  });

  it("returns an empty match for unknown IDs and undefined while loading", () => {
    expect(findApprovalsByShortId(approvals(3), "ffffffff")).toEqual([]);
    expect(findApprovalsByShortId(undefined, "00000001")).toBeUndefined();
  });
});
