// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it } from "vitest";
import { dedicatedIdentityAgents, useDedicatedIdentityAgents } from "./useDedicatedIdentityAgents";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const AGENT_COUNT = 800;
const SERVED_COUNT = 300;
const READS_PER_AGENT = 2;

let unmount: (() => void) | null = null;
afterEach(() => { unmount?.(); unmount = null; });

function countedAgents() {
  let reads = 0;
  const agents = Array.from({ length: AGENT_COUNT }, (_, index) => new Proxy(
    { id: `agent-${index}`, name: `Agent ${index}`, status: index % 50 === 0 ? "terminated" : "idle" },
    {
      get(target, property, receiver) {
        if (++reads > AGENT_COUNT * READS_PER_AGENT) throw new Error("Dedicated identity agents exceeded their collection work limit");
        return Reflect.get(target, property, receiver);
      },
    },
  ));
  const served = Array.from({ length: SERVED_COUNT }, (_, index) => `agent-${index * 2}`);
  return { agents, served, reads: () => reads };
}

describe("dedicated identity agents", () => {
  it("reads each agent a bounded number of times with hundreds of agents", () => {
    const { agents, served, reads } = countedAgents();
    const result = dedicatedIdentityAgents(agents, served);
    expect(result).toHaveLength(SERVED_COUNT - Math.ceil(SERVED_COUNT * 2 / 50));
    expect(reads()).toBeLessThanOrEqual(AGENT_COUNT * READS_PER_AGENT);
    expect(dedicatedIdentityAgents(agents, [])).toEqual([]);
  });

  it("does no collection work on rerenders with unchanged data", () => {
    const { agents, served, reads } = countedAgents();
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    const results: unknown[] = [];
    function Harness() {
      results.push(useDedicatedIdentityAgents(agents, served));
      return null;
    }
    unmount = () => { act(() => root.unmount()); host.remove(); };
    act(() => root.render(createElement(Harness)));
    const firstReads = reads();
    for (let index = 0; index < 20; index += 1) act(() => root.render(createElement(Harness)));
    expect(reads()).toBe(firstReads);
    expect(new Set(results).size).toBe(1);
  });
});
