// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { QuickAddResponsibilityDialog } from "@/components/responsibilities/QuickAddResponsibilityDialog";
import { MinichatWindow } from "@/components/minichat/MinichatWindow";
import { queryKeys } from "@/lib/queryKeys";
import { ComposerSubmitSetting } from "./ComposerSubmitSetting";

const mocks = vi.hoisted(() => ({ session: vi.fn(), update: vi.fn(), create: vi.fn() }));
vi.mock("@/api/auth", () => ({ authApi: { getSession: mocks.session } }));
vi.mock("@/api/workspacePreferences", () => ({ workspacePreferencesApi: { get: vi.fn(), update: mocks.update } }));
vi.mock("@/api/responsibilities", () => ({ responsibilitiesApi: { create: mocks.create } }));
vi.mock("@/context/CompanyContext", () => ({ useCompany: () => ({ selectedCompanyId: "company-1" }) }));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const preference = (submitWithModEnter: boolean | null) => ({
  userId: "u1", coordinatorWorkspaceEnabled: true, timeZone: null, submitWithModEnter, updatedAt: null,
});

describe("personal send shortcut", () => {
  let container: HTMLDivElement;
  let root: Root;
  let client: QueryClient;

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.session.mockResolvedValue({ user: { id: "u1" } });
    mocks.create.mockResolvedValue({ id: "r1" });
    client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity }, mutations: { retry: false } } });
    client.setQueryData(queryKeys.auth.session, { user: { id: "u1" } });
    client.setQueryData(queryKeys.instance.experimentalSettings, { enableLegacyComposerSubmit: false });
    client.setQueryData(queryKeys.workspacePreferences.mine("u1"), preference(null));
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });
  afterEach(() => {
    act(() => root.unmount());
    client.clear();
    container.remove();
  });

  const render = (ui: React.ReactElement) =>
    act(async () => { root.render(<QueryClientProvider client={client}>{ui}</QueryClientProvider>); });
  const toggle = () => container.querySelector<HTMLButtonElement>('[role="switch"]')!;

  it("is off by default, saves the person's choice, and shows a failed save", async () => {
    await render(<ComposerSubmitSetting />);
    expect(toggle().getAttribute("aria-checked")).toBe("false");

    mocks.update.mockResolvedValueOnce(preference(true));
    await act(async () => { toggle().click(); });
    await vi.waitFor(() => expect(toggle().getAttribute("aria-checked")).toBe("true"));
    expect(mocks.update).toHaveBeenCalledWith("company-1", { submitWithModEnter: true });

    mocks.update.mockRejectedValueOnce(new Error("nope"));
    await act(async () => { toggle().click(); });
    await vi.waitFor(() => expect(container.querySelector('[role="alert"]')).not.toBeNull());
    expect(toggle().getAttribute("aria-checked")).toBe("true");
  });

  it.each([
    ["MacIntel", "Use ⌘+Return to send", "Return", "Enter"],
    ["Win32", "Use Ctrl+Enter to send", "Enter", "Return"],
  ])("uses one name for the key on %s", async (platform, title, label, other) => {
    const spy = vi.spyOn(navigator, "platform", "get").mockReturnValue(platform);
    try {
      await render(<ComposerSubmitSetting />);
      expect(container.textContent).toContain(title);
      expect(container.textContent).toContain(`${label} adds a new line`);
      expect(container.textContent).not.toContain(other);
    } finally {
      spy.mockRestore();
    }
  });

  function type(textarea: HTMLTextAreaElement, value: string) {
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(textarea, value);
      textarea.dispatchEvent(new Event("input", { bubbles: true }));
    });
  }
  const press = (textarea: HTMLTextAreaElement, init: KeyboardEventInit = {}) =>
    act(async () => {
      textarea.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true, ...init }));
    });

  it("applies to Minichat", async () => {
    client.setQueryData(queryKeys.workspacePreferences.mine("u1"), preference(true));
    const onSendMessage = vi.fn();
    await render(
      <MinichatWindow
        open
        minimized={false}
        onClose={() => {}}
        onMinimizeChange={() => {}}
        context={{ kind: "record", kindLabel: "Record", entityTitle: "Acme", entityId: "1", pageUrl: "/", params: [] }}
        agents={[{ id: "a1", name: "Ada", status: "idle" } as never]}
        activeAgentId="a1"
        onSelectAgent={() => {}}
        messages={[]}
        onSendMessage={onSendMessage}
      />,
    );
    const textarea = container.querySelector<HTMLTextAreaElement>('textarea[aria-label="Message Ada"]')!;
    type(textarea, "hello");
    await press(textarea);
    expect(onSendMessage).not.toHaveBeenCalled();
    await press(textarea, { metaKey: true });
    expect(onSendMessage).toHaveBeenCalledWith("hello");
  });

  it("applies to the new responsibility sentence", async () => {
    client.setQueryData(queryKeys.workspacePreferences.mine("u1"), preference(true));
    await render(<QuickAddResponsibilityDialog open onOpenChange={() => {}} companyId="company-1" areas={[]} />);
    const textarea = document.querySelector<HTMLTextAreaElement>("textarea")!;
    type(textarea, "Replies go out\nwithin a day");
    await press(textarea);
    expect(mocks.create).not.toHaveBeenCalled();
    await press(textarea, { ctrlKey: true });
    await vi.waitFor(() => expect(mocks.create).toHaveBeenCalledWith("company-1", { title: "Replies go out within a day" }));
  });
});
