// @vitest-environment jsdom
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { useAgentComputerLogin, useLoginAttemptHost } from "./agent-computer-login";

const computer = "11111111-1111-4111-8111-111111111111";
type Agent = Parameters<typeof useAgentComputerLogin>[0]["agent"];
const draft = (lifecycleState: "preparing" | "verifying" | "paused", id = "agent-1"): Agent => ({
  id,
  adapterType: "paperclip_runner",
  defaultEnvironmentId: computer,
  lifecycleState,
  status: "paused",
});

let root: Root;
let host: HTMLDivElement;
let login: ReturnType<typeof useAgentComputerLogin> | undefined;

function Probe(props: Parameters<typeof useAgentComputerLogin>[0]) {
  login = useAgentComputerLogin(props);
  return null;
}

function render(agent: Agent, { settled = true, holdKey = "claude_local" } = {}) {
  flushSync(() => root.render(<Probe required agent={agent} environmentId={computer} instanceDefaultEnvironmentId={null}
    settled={settled} holdKey={holdKey} />));
}

beforeEach(() => {
  login = undefined;
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(() => {
  flushSync(() => root.unmount());
  host.remove();
});

describe("useAgentComputerLogin", () => {
  it("stays ready while the same computer is prepared again, but not for another agent", () => {
    render(draft("preparing"));
    expect(login).toEqual({ ready: false, ownComputer: false });
    render(draft("verifying"));
    expect(login).toEqual({ ready: true, ownComputer: true });
    render(draft("preparing"));
    expect(login).toEqual({ ready: true, ownComputer: true });
    render(draft("preparing", "agent-2"));
    expect(login).toEqual({ ready: false, ownComputer: false });
  });

  it("waits for the draft to settle on a newly chosen source before starting another sign-in", () => {
    render(draft("verifying"));
    expect(login).toEqual({ ready: true, ownComputer: true });
    render(draft("verifying"), { settled: false, holdKey: "codex_local" });
    expect(login).toEqual({ ready: false, ownComputer: false });
    render(draft("preparing"), { holdKey: "codex_local" });
    expect(login).toEqual({ ready: false, ownComputer: false });
    render(draft("preparing"), { holdKey: "claude_local" });
    expect(login).toEqual({ ready: false, ownComputer: false });
    render(draft("verifying"), { holdKey: "claude_local" });
    expect(login).toEqual({ ready: true, ownComputer: true });
  });

  it("does not wait for a draft held until its hire is approved", () => {
    render(draft("paused"));
    expect(login).toEqual({ ready: true, ownComputer: false });
  });
});

it("keeps an admitted sign-in on the same host until the attempt closes or the user changes source", () => {
  const fallback = { environmentId: "other", ready: true, canLogin: true, requiresAgent: true };
  const own = { ...fallback, environmentId: computer, agentId: "draft" };
  type Host = ReturnType<typeof useLoginAttemptHost>;
  function Attempt({ target, scope, active, admit }: { target: Host; scope: string; active: boolean; admit: boolean }) {
    const host = useLoginAttemptHost(scope, active, admit, target);
    return <span>{JSON.stringify(host)}</span>;
  }
  function choose(target: Host, active = true, admit = true, scope = "first") {
    flushSync(() => root.render(<Attempt target={target} scope={scope} active={active} admit={admit} />));
    return JSON.parse(host.textContent!);
  }

  expect(choose(own, true, false)).toEqual(own);
  expect(choose(fallback)).toEqual(fallback);
  expect(choose(own)).toEqual(fallback);
  expect(choose({ ...own, ready: false, canLogin: false })).toEqual(fallback);
  expect(choose(own, false)).toEqual(own);
  expect(choose(own)).toEqual(own);
  expect(choose(fallback)).toEqual(own);
  expect(choose(fallback, true, true, "second")).toEqual(fallback);
});
