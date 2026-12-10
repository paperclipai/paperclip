import { describe, expect, it } from "vitest";
import type { Agent } from "@paperclipai/shared";
import { reportsToPickerRows } from "./ReportsToPicker";

function agent(id: string, name: string, status: Agent["status"] = "idle"): Agent {
  return { id, name, status } as Agent;
}

describe("reportsToPickerRows", () => {
  it("lists candidate managers alphabetically by name, ignoring case", () => {
    const rows = reportsToPickerRows([
      agent("1", "Mac Coder"),
      agent("2", "Bug Bot (Deprecated)"),
      agent("3", "nibbler"),
      agent("4", "CTO"),
      agent("5", "Agent 10"),
      agent("6", "Agent 2"),
    ]);
    expect(rows.map((row) => row.name)).toEqual([
      "Agent 2",
      "Agent 10",
      "Bug Bot (Deprecated)",
      "CTO",
      "Mac Coder",
      "nibbler",
    ]);
  });

  it("sorts a large agent directory with n log n name reads", () => {
    const size = 1000;
    const limit = 2 * size * Math.ceil(Math.log2(size)) + size;
    let nameReads = 0;
    const agents = Array.from({ length: size }, (_, index) => {
      const name = `Agent ${(index * 7919) % size}`;
      const row = { id: String(index), status: "idle" } as Agent;
      Object.defineProperty(row, "name", {
        get() {
          nameReads += 1;
          if (nameReads > limit) throw new Error(`name read more than ${limit} times`);
          return name;
        },
      });
      return row;
    });

    const rows = reportsToPickerRows(agents);

    expect(rows).toHaveLength(size);
    expect(rows[0]!.name).toBe("Agent 0");
    expect(rows[size - 1]!.name).toBe(`Agent ${size - 1}`);
  });

  it("drops terminated and excluded agents without mutating the input", () => {
    const agents = [agent("1", "Zed"), agent("2", "Gone", "terminated"), agent("3", "Self"), agent("4", "Amy")];
    const rows = reportsToPickerRows(agents, ["3"]);
    expect(rows.map((row) => row.id)).toEqual(["4", "1"]);
    expect(agents.map((row) => row.id)).toEqual(["1", "2", "3", "4"]);
  });
});
