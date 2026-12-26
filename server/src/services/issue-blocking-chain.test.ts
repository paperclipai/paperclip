import { expect, it } from "vitest";
import { findBlockingChain } from "./issue-blocking-chain.js";

it("visits each reachable issue once for a batch of unrelated blockers", () => {
  const graph = new Map<string, string[]>();
  for (let i = 0; i < 1000; i++) graph.set(String(i), [String(i + 1)]);
  let reads = 0;
  const adjacency = { get(id: string) { reads++; return graph.get(id); } };
  const blockers = Array.from({ length: 100 }, (_, i) => `other-${i}`);
  expect(findBlockingChain(adjacency, "0", blockers)).toBeNull();
  expect(reads).toBe(1001);
});

it("preserves request order and the first shortest chain through a cyclic graph", () => {
  const graph = new Map([
    ["a", ["b", "c"]],
    ["b", ["a", "d", "e"]],
    ["c", ["d"]],
    ["e", ["d"]],
  ]);
  expect(findBlockingChain(graph, "a", ["missing", "d", "b"])).toEqual(["a", "b", "d"]);
  expect(findBlockingChain(graph, "a", ["c", "d"])).toEqual(["a", "c"]);
});
