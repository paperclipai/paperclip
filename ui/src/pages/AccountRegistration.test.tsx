import type { ComponentProps } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { queryKeys } from "@/lib/queryKeys";
import { InstanceGeneralSettings } from "./InstanceGeneralSettings";

const updateGeneral = vi.hoisted(() => vi.fn());
const buttons = new Map<string, ComponentProps<"button">>();
vi.mock("@/api/instanceSettings", () => ({ instanceSettingsApi: { updateGeneral } }));
vi.mock("@/api/access", () => ({ accessApi: {} }));
vi.mock("@/api/health", () => ({ healthApi: {} }));
vi.mock("@/context/BreadcrumbContext", () => ({ useBreadcrumbs: () => ({}) }));
vi.mock("@/hooks/useSignOut", () => ({ useSignOut: () => ({ reset: vi.fn(), isPending: false }) }));
vi.mock("@/components/ui/button", () => ({
  Button: (props: ComponentProps<"button">) => {
    buttons.set(String(props.children), props);
    return <button {...props} />;
  },
}));

let client: QueryClient;
const confirm = vi.fn();

beforeEach(() => {
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  client.setQueryData(queryKeys.health, { deploymentMode: "authenticated" });
  client.setQueryData(queryKeys.access.currentBoardAccess, { isInstanceAdmin: true });
  client.setQueryData(queryKeys.instance.generalSettings, { registration: { mode: "invite", locked: false } });
  vi.stubGlobal("window", { confirm });
});

afterEach(() => {
  client.clear();
  buttons.clear();
  vi.resetAllMocks();
  vi.unstubAllGlobals();
});

function renderSettings() {
  return renderToStaticMarkup(
    <QueryClientProvider client={client}>
      <InstanceGeneralSettings embedded />
    </QueryClientProvider>,
  );
}

function choose(label: string) {
  const button = buttons.get(label);
  expect(button?.disabled).toBe(false);
  button!.onClick!({} as React.MouseEvent<HTMLButtonElement>);
}

describe("Account registration", () => {
  it("hides controls when the operator hides registration", () => {
    client.setQueryData(queryKeys.health, { deploymentMode: "authenticated", hiddenSettings: ["instance.general.registration"] });
    expect(renderSettings()).not.toContain("Account registration");
  });

  it("hides controls when the server omits registration", () => {
    client.setQueryData(queryKeys.instance.generalSettings, {});
    expect(renderSettings()).not.toContain("Account registration");
  });

  it("does not grant access to company admins", () => {
    client.setQueryData(queryKeys.access.currentBoardAccess, {
      isInstanceAdmin: false, memberships: [{ membershipRole: "admin", status: "active" }],
    });
    expect(renderSettings()).not.toContain("Account registration");
  });

  it("keeps cached admin settings visible but read-only on a transient access failure", async () => {
    await expect(client.fetchQuery({
      queryKey: queryKeys.access.currentBoardAccess,
      queryFn: async () => { throw new TypeError("Failed to fetch"); },
    })).rejects.toThrow();
    const markup = renderSettings();
    expect(markup).toContain("Account registration");
    expect(markup).not.toContain('role="alert"');
    expect(buttons.get("Open")?.disabled).toBe(true);
  });

  it("fails closed and surfaces errors when the access check fails", async () => {
    await expect(client.fetchQuery({
      queryKey: queryKeys.access.currentBoardAccess,
      queryFn: async () => { throw new Error("Access check failed"); },
    })).rejects.toThrow("Access check failed");
    const markup = renderSettings();
    expect(markup).not.toContain("Account registration");
    expect(markup).toContain('role="alert"');
  });

  it("shows the configured mode but disables all changes when locked", () => {
    client.setQueryData(queryKeys.instance.generalSettings, { registration: { mode: "disabled", locked: true } });
    expect(renderSettings()).toContain("server configuration");
    expect(buttons.get("Disabled")?.["aria-pressed"]).toBe(true);
    for (const label of ["Open", "Invite only", "Disabled"]) expect(buttons.get(label)?.disabled).toBe(true);
  });

  it("lets an instance admin switch from Disabled to Invite only when unlocked", async () => {
    client.setQueryData(queryKeys.instance.generalSettings, { registration: { mode: "disabled", locked: false } });
    renderSettings();
    expect(buttons.get("Disabled")?.["aria-pressed"]).toBe(true);
    for (const label of ["Open", "Invite only", "Disabled"]) expect(buttons.get(label)?.disabled).toBe(false);

    choose("Invite only");
    await vi.waitFor(() => expect(client.getQueryState(queryKeys.health)?.isInvalidated).toBe(true));
    expect(confirm).not.toHaveBeenCalled();
    expect(updateGeneral).toHaveBeenCalledOnce();
    expect(updateGeneral.mock.calls[0][0]).toEqual({ registrationMode: "invite" });
  });

  it("requires confirmation before opening registration and refreshes both queries", async () => {
    renderSettings();
    expect(buttons.get("Invite only")?.["aria-pressed"]).toBe(true);
    confirm.mockReturnValueOnce(false).mockReturnValueOnce(true);
    choose("Open");
    expect(confirm).toHaveBeenCalledOnce();
    expect(client.isMutating()).toBe(0);
    choose("Open");
    await vi.waitFor(() => expect(client.getQueryState(queryKeys.health)?.isInvalidated).toBe(true));
    expect(client.getQueryState(queryKeys.instance.generalSettings)?.isInvalidated).toBe(true);
    expect(updateGeneral).toHaveBeenCalledOnce();
    expect(updateGeneral.mock.calls[0][0]).toEqual({ registrationMode: "open" });
  });

  it("does not prompt for a restriction or invalidate health after a failed save", async () => {
    updateGeneral.mockRejectedValueOnce(new Error("Save failed"));
    renderSettings();
    choose("Disabled");
    await vi.waitFor(() => expect(client.isMutating()).toBe(0));
    expect(confirm).not.toHaveBeenCalled();
    expect(updateGeneral.mock.calls[0][0]).toEqual({ registrationMode: "disabled" });
    expect(client.getQueryState(queryKeys.health)?.isInvalidated).toBe(false);
  });
});
