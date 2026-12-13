// @vitest-environment jsdom

import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ConnectionGrantKind } from "@paperclipai/shared";
import { AccessStepContent, connectionDefaultSummarySentence, type InstallChoice } from "./ConnectionSetupFlow";

vi.mock("@/lib/router", () => ({
  Link: ({ to, children }: { to: string; children: React.ReactNode }) => <a href={to}>{children}</a>,
  useNavigate: () => vi.fn(),
  useParams: () => ({}),
  useSearchParams: () => [new URLSearchParams(), vi.fn()],
}));

// eslint-disable-next-line @typescript-eslint/no-explicit-any
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

const agents = [{ id: "agent-1", name: "Reviewer" }, { id: "agent-2", name: "Builder" }];
const groups = [
  { id: "group-1", name: "Code reviewers", agentIds: ["agent-1"] },
  { id: "group-2", name: "Release bots", agentIds: ["agent-1", "agent-2"] },
];

function AccessHarness({ canChooseAgents, initialChoice }: { canChooseAgents: boolean; initialChoice: InstallChoice }) {
  const [grantKind, setGrantKind] = useState<ConnectionGrantKind>("user");
  const [installChoice, setInstallChoice] = useState<InstallChoice>(initialChoice);
  const [installAgentIds, setInstallAgentIds] = useState<Set<string>>(new Set());
  const [installGroupIds, setInstallGroupIds] = useState<Set<string>>(new Set());
  return (
    <AccessStepContent
      agents={agents}
      groups={groups}
      authKind="oauth"
      grantKinds={["user", "agent", "organization"]}
      grantKind={grantKind}
      setGrantKind={setGrantKind}
      installChoice={installChoice}
      setInstallChoice={setInstallChoice}
      installAgentIds={installAgentIds}
      setInstallAgentIds={setInstallAgentIds}
      installGroupIds={installGroupIds}
      setInstallGroupIds={setInstallGroupIds}
      canChooseAgents={canChooseAgents}
      submitLabel="Connect"
      onBack={vi.fn()}
      onContinue={vi.fn()}
    />
  );
}

function radioTitles() {
  return Array.from(document.body.querySelectorAll("[role='radio']")).map((radio) => radio.textContent ?? "");
}

function connectButton() {
  return Array.from(document.body.querySelectorAll("button")).find((button) => button.textContent?.trim() === "Connect") as HTMLButtonElement;
}

function groupCheckbox(name: string) {
  const row = Array.from(document.body.querySelectorAll("label")).find((label) => label.textContent?.includes(name));
  return row?.querySelector("button[role='checkbox']") as HTMLButtonElement | null;
}

describe("AccessStepContent agent groups", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
  });

  it("offers an admin specific agents, agent groups and any agent", async () => {
    await act(async () => root.render(<AccessHarness canChooseAgents initialChoice="all" />));

    expect(radioTitles().some((title) => title.includes("Just agents I pick"))).toBe(true);
    expect(radioTitles().some((title) => title.includes("Agent groups"))).toBe(true);
    expect(radioTitles().some((title) => title.includes("Any agent"))).toBe(true);

    const groupsOption = Array.from(document.body.querySelectorAll("[role='radio']")).find((radio) => radio.textContent?.includes("Agent groups")) as HTMLButtonElement;
    await act(async () => groupsOption.click());

    expect(container.textContent).toContain("Code reviewers");
    expect(connectButton().disabled).toBe(true);
    await act(async () => groupCheckbox("Release bots")?.click());
    expect(connectButton().disabled).toBe(false);
  });

  it("shows a member only the agent groups", async () => {
    await act(async () => root.render(<AccessHarness canChooseAgents={false} initialChoice="groups" />));

    const titles = radioTitles();
    expect(titles.some((title) => title.includes("Just agents I pick"))).toBe(false);
    expect(titles.some((title) => title.includes("Any agent"))).toBe(false);
    expect(titles.some((title) => title.includes("A dedicated account for an agent"))).toBe(false);
    expect(container.textContent).toContain("A company owner or admin manages the groups.");
    expect(container.textContent).toContain("2 agents");

    expect(connectButton().disabled).toBe(true);
    await act(async () => groupCheckbox("Code reviewers")?.click());
    expect(connectButton().disabled).toBe(false);
  });

  it("keeps a member from continuing with specific agents or any agent", async () => {
    await act(async () => root.render(<AccessHarness canChooseAgents={false} initialChoice="all" />));

    expect(connectButton().disabled).toBe(true);
  });

  it("shows a retryable error instead of an empty list when the groups fail to load", async () => {
    const retry = vi.fn();
    await act(async () => root.render(
      <AccessStepContent
        agents={agents}
        groups={[]}
        groupsLoadFailure={{ error: new Error("Network down"), retry, retrying: false }}
        authKind="oauth"
        grantKind="user"
        setGrantKind={vi.fn()}
        installChoice="groups"
        setInstallChoice={vi.fn()}
        installAgentIds={new Set()}
        setInstallAgentIds={vi.fn()}
        installGroupIds={new Set()}
        setInstallGroupIds={vi.fn()}
        canChooseAgents={false}
        submitLabel="Connect"
        onBack={vi.fn()}
        onContinue={vi.fn()}
      />,
    ));

    expect(container.textContent).not.toContain("There are no agent groups yet");
    const retryButton = Array.from(document.body.querySelectorAll("button")).find((button) => button.textContent?.includes("Retry"));
    await act(async () => retryButton?.click());
    expect(retry).toHaveBeenCalled();
  });

  it("states the chosen agent groups in the default summary", () => {
    expect(connectionDefaultSummarySentence({ grantKind: "user", authKind: "oauth", installChoice: "groups", installCount: 2 }))
      .toBe("Connects as you, available to 2 agent groups.");
    expect(connectionDefaultSummarySentence({ grantKind: "user", authKind: "oauth", installChoice: "groups", installCount: 0 }))
      .toBe("Connects as you, no agent groups selected yet.");
  });
});
