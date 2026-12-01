// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Agent, ConnectionGrant, ConnectionGrantsResponse, ToolConnectionCapabilities } from "@paperclipai/shared";
import { IdentitiesSection } from "./IdentitiesSection";
import { PermissionsPanel } from "./PermissionsPanel";
import { installStateFrom } from "@/lib/tool-installs";

vi.mock("@/components/ProviderToolIcon", () => ({ ProviderToolIcon: () => null }));
vi.mock("@/lib/router", async () => {
  const actual = await vi.importActual<typeof import("react-router-dom")>("react-router-dom");
  return {
    useSearchParams: actual.useSearchParams,
    Link: ({ to, children }: { to: string; children: React.ReactNode }) => <a href={to}>{children}</a>,
  };
});

let root: ReturnType<typeof createRoot>;
let container: HTMLDivElement;
afterEach(async () => {
  await act(() => root?.unmount());
  container?.remove();
});

async function render(node: React.ReactNode) {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  await act(() => root.render(<MemoryRouter>{node}</MemoryRouter>));
}

const oldBot = { id: "agent-old", name: "Review Bot", urlKey: "review-bot" };
const newBot = { id: "agent-new", name: "Triage Bot", urlKey: "triage-bot" };

function identities(sharedWithAgents: Array<typeof oldBot>) {
  const grant = { id: "grant-1", kind: "agent", subjectAgentId: oldBot.id, status: "active", providerTenant: {} } as unknown as ConnectionGrant;
  return (
    <IdentitiesSection
      appName="GitHub"
      credentialPolicy="per_agent"
      ownerUserId={null}
      connectedUser={null}
      dedicatedAgent={oldBot}
      sharedWithAgents={sharedWithAgents}
      grantsQuery={{ grants: [grant], capabilities: { canConfigure: true }, currentUserId: "user-1", members: [] } as unknown as ConnectionGrantsResponse}
      loading={false}
      error={false}
      onConnectAsMe={vi.fn()}
      onConnectOrganization={vi.fn()}
      onConnectAgent={vi.fn()}
      onReplaceAudience={vi.fn()}
      connectPending={false}
      audiencePending={false}
      audienceError={null}
      audienceGrantId={null}
      onOpenAudience={vi.fn()}
      onCloseAudience={vi.fn()}
    />
  );
}

describe("dedicated GitHub identity shared by picked agents", () => {
  it("names every agent that uses the dedicated account", async () => {
    await render(identities([oldBot, newBot]));
    expect(container.textContent).toContain("These agents use this GitHub account");
    expect(container.textContent).toContain("Used by Review Bot, Triage Bot");
    expect(container.textContent).not.toContain("Used only by");
  });

  it("keeps the single-agent wording when only the signed-in agent uses it", async () => {
    await render(identities([oldBot]));
    expect(container.textContent).toContain("This agent uses this GitHub account");
    expect(container.textContent).toContain("Used only by Review Bot");
  });

  it("offers only picked agents for a dedicated connection", async () => {
    const agents = [oldBot, newBot].map((agent) => ({ ...agent, status: "idle", title: null })) as unknown as Agent[];
    await render(
      <PermissionsPanel
        connectionId="conn-1"
        appName="GitHub"
        agents={agents}
        access={{ mode: "specific", agentIds: new Set([oldBot.id, newBot.id]) }}
        dedicatedIdentity
        install={installStateFrom([])}
        capabilities={{ canConfigure: true } as ToolConnectionCapabilities}
        readOnly={[]}
        canChange={[]}
        quarantined={[]}
        enabledIds={new Set()}
        askFirstIds={new Set()}
        pending={false}
        refreshPending={false}
        onSaveAccess={vi.fn()}
        onSetActionPermission={vi.fn()}
        onReviewQuarantined={vi.fn()}
        onRefreshActions={vi.fn()}
        actions={null}
      />,
    );
    const options = [...container.querySelectorAll<HTMLButtonElement>('[role="radio"]')];
    const anyAgent = options.find((option) => option.textContent?.includes("Any agent"));
    const picked = options.find((option) => option.textContent?.includes("Just agents I pick"));
    expect(anyAgent?.disabled).toBe(true);
    expect(anyAgent?.textContent).toContain("Unavailable for a dedicated account");
    expect(picked?.disabled).toBe(false);
    expect(picked?.textContent).toContain("Selected agents share this connection's account.");
  });
});
