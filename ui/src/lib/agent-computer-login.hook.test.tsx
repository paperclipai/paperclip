// @vitest-environment jsdom
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { useAgentComputerLoginReady } from "./agent-computer-login";

const computer = "11111111-1111-4111-8111-111111111111";
type Agent = Parameters<typeof useAgentComputerLoginReady>[0]["agent"];
const draft = (lifecycleState: "preparing" | "verifying", id = "agent-1"): Agent => ({
  id,
  adapterType: "paperclip_runner",
  defaultEnvironmentId: computer,
  lifecycleState,
  status: "paused",
});

let root: Root;
let host: HTMLDivElement;
let ready: boolean | undefined;

function Probe(props: Parameters<typeof useAgentComputerLoginReady>[0]) {
  ready = useAgentComputerLoginReady(props);
  return null;
}

function render(agent: Agent) {
  flushSync(() => root.render(<Probe required agent={agent} environmentId={computer} instanceDefaultEnvironmentId={null} />));
}

beforeEach(() => {
  ready = undefined;
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(() => {
  flushSync(() => root.unmount());
  host.remove();
});

describe("useAgentComputerLoginReady", () => {
  it("stays ready while the same computer is prepared again, but not for another agent", () => {
    render(draft("preparing"));
    expect(ready).toBe(false);
    render(draft("verifying"));
    expect(ready).toBe(true);
    render(draft("preparing"));
    expect(ready).toBe(true);
    render(draft("preparing", "agent-2"));
    expect(ready).toBe(false);
  });
});
