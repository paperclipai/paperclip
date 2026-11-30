// @vitest-environment jsdom
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { useAgentComputerLoginReady } from "./agent-computer-login";

const computer = "11111111-1111-4111-8111-111111111111";
const other = "22222222-2222-4222-8222-222222222222";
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

function render(agent: Agent, environmentId = computer, required = true) {
  flushSync(() => root.render(<Probe required={required} agent={agent} environmentId={environmentId} instanceDefaultEnvironmentId={null} />));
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
  it("is ready when the login needs no agent", () => {
    render(null, computer, false);
    expect(ready).toBe(true);
  });

  it("waits for the first preparation", () => {
    render(draft("preparing"));
    expect(ready).toBe(false);
    render(draft("verifying"));
    expect(ready).toBe(true);
  });

  it("stays ready while a configuration change prepares the same computer again", () => {
    render(draft("verifying"));
    render(draft("preparing"));
    expect(ready).toBe(true);
  });

  it("waits again for another agent or another environment", () => {
    render(draft("verifying"));
    render(draft("preparing", "agent-2"));
    expect(ready).toBe(false);
    render({ ...draft("preparing")!, defaultEnvironmentId: other }, other);
    expect(ready).toBe(false);
  });
});
