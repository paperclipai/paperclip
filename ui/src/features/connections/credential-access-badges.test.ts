import { expect, it, vi } from "vitest";
import { credentialAccessBadges } from "./credential-access-badges";

it("limits the visible badges and stops scanning once the first four matches are found", () => {
  const agents = Array.from({ length: 500 }, (_, i) => ({ id: String(i) }));
  const selected = new Set(["4", "10", "100", "200", "400"]);
  const lookups = vi.spyOn(selected, "has");
  expect(credentialAccessBadges(agents, selected, true)).toEqual({ visible: agents.slice(0, 4), remaining: 496 });
  expect(lookups).not.toHaveBeenCalled();
  expect(credentialAccessBadges(agents, selected, false)).toEqual({
    visible: [agents[4], agents[10], agents[100], agents[200]], remaining: 1,
  });
  expect(lookups).toHaveBeenCalledTimes(201);
});
