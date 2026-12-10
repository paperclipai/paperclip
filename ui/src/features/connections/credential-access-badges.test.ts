import { expect, it, vi } from "vitest";
import { partitionCredentialAgents } from "./credential-access-badges";

it("shows every selected agent and offers only unselected agents in one pass", () => {
  const agents = Array.from({ length: 500 }, (_, i) => ({ id: String(i) }));
  const ids = new Set(["4", "10", "100", "200", "400"]);
  const lookups = vi.spyOn(ids, "has");
  const { selected, available } = partitionCredentialAgents(agents, ids);
  expect(lookups).toHaveBeenCalledTimes(agents.length);
  expect(selected.map(agent => agent.id)).toEqual([...ids]);
  expect(available).toEqual(agents.filter(agent => !ids.has(agent.id)));
});
