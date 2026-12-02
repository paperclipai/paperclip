import { describe, expect, it } from "vitest";
import { addRecentlyViewed, type ViewedEntity } from "./recently-viewed";

const issue = (id: string): ViewedEntity => ({ kind: "Issue", id, title: id, to: `/issues/${id}` });

describe("Recently viewed", () => {
  it("moves an existing entity to the top and refreshes its title", () => {
    const project = { ...issue("1"), kind: "Project" } as const;
    const renamed = { ...issue("1"), title: "Updated" };
    expect(addRecentlyViewed([issue("2"), issue("1"), project], renamed)).toEqual([renamed, issue("2"), project]);
  });

  it("deduplicates an issue opened through Sessions", () => {
    const session = { ...issue("1"), kind: "Session", to: "/sessions/1" } as const;
    expect(addRecentlyViewed([issue("1"), issue("2")], session)).toEqual([session, issue("2")]);
  });

  it("keeps the latest 15 distinct visits", () => {
    let entries: ViewedEntity[] = [];
    for (let index = 0; index < 20; index++) entries = addRecentlyViewed(entries, issue(String(index)));
    expect(entries.map(entry => Number(entry.id))).toEqual(Array.from({ length: 15 }, (_, index) => 19 - index));
  });
});
