// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ConnectToolAppResult, WorkloadGrantStatus } from "@paperclipai/shared";
import { ApiError } from "@/api/client";
import { newCustomHeaderRow } from "@/pages/apps/generic-mcp-connect";
import { GenericMcpConnectStep } from "./GenericMcpConnectStep";
import { WorkloadGrantSetup, type WorkloadGrantClient } from "./WorkloadGrantSetup";

const toolsApi = vi.hoisted(() => ({ createWorkloadGrant: vi.fn() }));
vi.mock("@/api/tools", () => ({ toolsApi }));
vi.mock("@/pages/apps/AppLogo", () => ({ AppLogo: () => null }));

const status: WorkloadGrantStatus = {
  connectionId: "connection-1",
  issuer: "https://paperclip.example/oidc/companies/company-1",
  jwksUri: "https://paperclip.example/oidc/companies/company-1/jwks.json",
  discoveryUrl: "https://paperclip.example/oidc/companies/company-1/.well-known/openid-configuration",
  issuerChanged: false,
  grantAdvertised: true,
  authorizationServerIssuer: "https://auth.example",
  tokenEndpoint: "https://auth.example/oauth/token",
  resource: "https://mcp.example/mcp",
  agentSubjectPrefix: "agent:",
  connectionSubject: "connection:connection-1",
};

describe("Workload identity in the custom server step", () => {
  let root: Root;
  let container: HTMLDivElement;

  beforeEach(() => {
    sessionStorage.clear();
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
  });
  afterEach(() => {
    act(() => root.unmount());
    container.remove();
  });

  const radio = (label: string) =>
    [...container.querySelectorAll('[role="radio"]')].find((item) => item.textContent?.includes(label)) as HTMLElement | undefined;
  const button = (label: string) =>
    [...container.querySelectorAll("button")].find((item) => item.textContent === label) as HTMLButtonElement | undefined;

  async function renderStep(workloadGrant: { companyId: string; onConnected: () => void } | null) {
    await act(async () => {
      root.render(
        <GenericMcpConnectStep
          link="https://mcp.example/mcp" name="" needsKey={false} keyValue="" onKeyChange={() => undefined}
          authMode="auto" onAuthModeChange={() => undefined} headers={[newCustomHeaderRow()]} onHeadersChange={() => undefined}
          oauthClientId="" onOAuthClientIdChange={() => undefined} oauthClientSecret="" onOAuthClientSecretChange={() => undefined}
          advancedOpen onAdvancedOpenChange={() => undefined} guidance={null} submitting={false}
          onBack={() => undefined} onConnect={() => undefined}
          machineSignIn={{ companyId: "company-1", onConnected: () => undefined }}
          workloadGrant={workloadGrant}
        />,
      );
    });
  }

  it("is offered only when enabled, and replaces Check link with its own setup", async () => {
    await renderStep(null);
    expect(radio("Workload identity")).toBeUndefined();

    await renderStep({ companyId: "company-1", onConnected: () => undefined });
    await act(async () => { radio("Workload identity")!.click(); });
    expect(container.querySelector('[data-testid="workload-grant-setup"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="machine-sign-in-setup"]')).toBeNull();
    expect(button("Check link")).toBeUndefined();
    expect(button("Continue")).toBeDefined();
  });

  it("moves between both own-setup choices with the arrow keys", async () => {
    await renderStep({ companyId: "company-1", onConnected: () => undefined });
    await act(async () => { radio("Machine sign-in")!.click(); });
    await act(async () => {
      radio("Machine sign-in")!.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
    });
    expect(container.querySelector('[data-testid="workload-grant-setup"]')).not.toBeNull();
    expect(radio("Workload identity")!.getAttribute("aria-checked")).toBe("true");
    expect(document.activeElement).toBe(radio("Workload identity"));
  });

  it("shows the issuer to register, then tests and hands back the connected result", async () => {
    const connected = { connectionId: "connection-1" } as ConnectToolAppResult;
    const client: WorkloadGrantClient = {
      create: vi.fn(async () => ({ connectionId: "connection-1", connection: {} as never, workloadGrant: status })),
      test: vi.fn(async () => connected),
      status: vi.fn(async () => status),
    };
    const onConnected = vi.fn();
    await act(async () => {
      root.render(
        <WorkloadGrantSetup companyId="company-1" link="https://mcp.example/mcp" client={client} onBack={() => undefined} onConnected={onConnected} />,
      );
    });
    await act(async () => { button("Continue")!.click(); });
    expect(client.create).toHaveBeenCalledWith("company-1", { link: "https://mcp.example/mcp" });
    const values = [...container.querySelectorAll("input[readonly]")].map((input) => (input as HTMLInputElement).value);
    expect(values).toEqual([status.issuer, status.jwksUri, status.authorizationServerIssuer]);
    expect(container.textContent).toContain("connection:connection-1");
    await act(async () => { button("Test connection")!.click(); });
    expect(client.test).toHaveBeenCalledWith("connection-1");
    expect(onConnected).toHaveBeenCalledWith(connected);
  });

  it("starts over from a saved draft that can no longer be used", async () => {
    const link = "https://mcp.example/mcp";
    const draftKey = `paperclip.workload-grant-draft.v1:company-1:new:${link}`;
    sessionStorage.setItem(draftKey, "connection-1");
    const client: WorkloadGrantClient = {
      create: vi.fn(async () => ({ connectionId: "connection-2", connection: {} as never, workloadGrant: { ...status, connectionId: "connection-2" } })),
      test: vi.fn(),
      status: vi.fn(async () => ({ ...status, issuerChanged: true })),
    };
    await act(async () => {
      root.render(<WorkloadGrantSetup companyId="company-1" link={link} client={client} onBack={() => undefined} onConnected={() => undefined} />);
    });
    expect(button("Test connection")!.disabled).toBe(true);
    await act(async () => { button("Start over")!.click(); });
    expect(sessionStorage.getItem(draftKey)).toBeNull();
    expect(container.querySelector("#workload-grant-authorization-server")).not.toBeNull();
    await act(async () => { button("Continue")!.click(); });
    expect(sessionStorage.getItem(draftKey)).toBe("connection-2");
    expect(button("Test connection")!.disabled).toBe(false);
  });

  it("keeps the sign-in choice fixed while a workload identity request runs", async () => {
    let finish: (error: Error) => void = () => undefined;
    toolsApi.createWorkloadGrant.mockReturnValue(new Promise((_resolve, reject) => { finish = reject; }));
    await renderStep({ companyId: "company-1", onConnected: () => undefined });
    await act(async () => { radio("Workload identity")!.click(); });
    await act(async () => { button("Continue")!.click(); });
    expect((radio("Machine sign-in") as HTMLButtonElement).disabled).toBe(true);
    await act(async () => {
      radio("Workload identity")!.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowUp", bubbles: true }));
    });
    expect(container.querySelector('[data-testid="workload-grant-setup"]')).not.toBeNull();
    await act(async () => { finish(new Error("Not found")); });
    expect((radio("Machine sign-in") as HTMLButtonElement).disabled).toBe(false);
  });

  it("frees the sign-in choices when setup is removed during a request", async () => {
    toolsApi.createWorkloadGrant.mockReturnValue(new Promise(() => undefined));
    await renderStep({ companyId: "company-1", onConnected: () => undefined });
    await act(async () => { radio("Workload identity")!.click(); });
    await act(async () => { button("Continue")!.click(); });
    await renderStep(null);
    expect((radio("Machine sign-in") as HTMLButtonElement).disabled).toBe(false);
  });

  it("does not finish a connection after its setup is removed", async () => {
    let finish: (result: ConnectToolAppResult) => void = () => undefined;
    const client: WorkloadGrantClient = {
      create: vi.fn(),
      test: vi.fn(() => new Promise<ConnectToolAppResult>((resolve) => { finish = resolve; })),
      status: vi.fn(),
    };
    const onConnected = vi.fn();
    await act(async () => {
      root.render(<WorkloadGrantSetup companyId="company-1" link="https://mcp.example/mcp" client={client} initialStatus={status} onBack={() => undefined} onConnected={onConnected} />);
    });
    await act(async () => { button("Test connection")!.click(); });
    await act(async () => { root.render(null); });
    await act(async () => { finish({ connectionId: "connection-1" } as ConnectToolAppResult); });
    expect(onConnected).not.toHaveBeenCalled();
  });

  describe("with a saved draft", () => {
    const link = "https://mcp.example/mcp";
    const draftKey = `paperclip.workload-grant-draft.v1:company-1:new:${link}`;
    const renderSetup = async (client: WorkloadGrantClient) => {
      sessionStorage.setItem(draftKey, "connection-1");
      await act(async () => {
        root.render(<WorkloadGrantSetup companyId="company-1" link={link} client={client} onBack={() => undefined} onConnected={() => undefined} />);
      });
    };

    it("keeps the draft and offers a retry after a short failure", async () => {
      const client: WorkloadGrantClient = {
        create: vi.fn(), test: vi.fn(),
        status: vi.fn().mockRejectedValueOnce(new ApiError("Unavailable", 503, null)).mockResolvedValue(status),
      };
      await renderSetup(client);
      expect(sessionStorage.getItem(draftKey)).toBe("connection-1");
      expect(button("Continue")).toBeUndefined();
      await act(async () => { button("Try again")!.click(); });
      expect(button("Test connection")).toBeDefined();
      expect(client.create).not.toHaveBeenCalled();
    });

    it.each([404, 422])("forgets a draft the server reports as unusable (%i)", async (code) => {
      await renderSetup({ create: vi.fn(), test: vi.fn(), status: vi.fn().mockRejectedValue(new ApiError("Gone", code, null)) });
      expect(sessionStorage.getItem(draftKey)).toBeNull();
      expect(button("Continue")!.disabled).toBe(false);
    });
  });
});
