// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { FinanceAccount, FinanceConnectionStatus } from "@paperclipai/shared";
import { FinancePanel, financeStatusLine, formatMoney } from "./ConnectedFinanceSources";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const status = (over: Partial<FinanceConnectionStatus>): FinanceConnectionStatus => ({
  provider: "simplefin", connected: false, lastSyncedAt: null, lastAttemptAt: null, lastError: null, institutionErrors: [], accountCount: 0, ...over,
});

const account: FinanceAccount = {
  id: "a1", provider: "mercury", name: "Veto Operating", institution: "Mercury", type: "checking", mask: "4321",
  currency: "USD", balance: "50123.45", availableBalance: "50000.00", balanceDate: null, syncedAt: new Date().toISOString(),
};

function setInput(input: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
  setter.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
}

describe("FinancePanel", () => {
  let container: HTMLDivElement;
  let root: Root;
  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });
  afterEach(() => {
    act(() => root.unmount());
    container.remove();
  });

  const handlers = () => ({ onConnect: vi.fn(), onSync: vi.fn(), onDisconnect: vi.fn() });

  it("shows the setup steps and sends a pasted token once", () => {
    const h = handlers();
    act(() => root.render(<FinancePanel connections={[]} accounts={[]} {...h} />));
    expect(container.textContent).toContain("SimpleFIN Bridge");
    expect(container.textContent).toContain("Merrill, Bank of America, Fidelity, Schwab and Chase");
    expect(container.textContent).toContain("Settings → API tokens");
    expect(container.textContent).toContain("Nothing in Paperclip can pay, transfer or change anything at a bank");
    expect(container.textContent).toContain("CreditWise");
    expect(container.textContent).toContain("no Capital One account or card needed");
    expect(container.textContent).toContain("Credit Karma");
    const input = container.querySelector<HTMLInputElement>('input[aria-label="Mercury read-only API token"]')!;
    expect(input.type).toBe("password");
    act(() => setInput(input, " secret-token:invented "));
    act(() => input.form!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })));
    expect(h.onConnect).toHaveBeenCalledWith("mercury", "secret-token:invented");
    expect(input.value).toBe("");
  });

  it("shows status, institution errors and balances when connected, with Sync now", () => {
    const h = handlers();
    act(() => root.render(
      <FinancePanel
        connections={[
          status({ connected: true, lastSyncedAt: new Date().toISOString(), accountCount: 0,
            institutionErrors: [{ institution: "Chase", message: "Re-link needed" }] }),
          status({ provider: "mercury", connected: true, lastSyncedAt: new Date().toISOString(), accountCount: 1 }),
        ]}
        accounts={[account]}
        {...h}
      />,
    ));
    expect(container.textContent).toContain("Chase needs attention at SimpleFIN");
    const mercury = container.querySelector('[data-finance-provider="mercury"]')!;
    // Balances start hidden; Show balances reveals them, Hide balances hides them again.
    expect(container.textContent).not.toContain("$50,123.45");
    expect(container.textContent).not.toContain("available");
    expect(mercury.textContent).toContain("••••••");
    const show = [...mercury.querySelectorAll("button")].find(b => b.textContent?.includes("Show balances"))!;
    act(() => show.click());
    expect(mercury.textContent).toContain("$50,123.45");
    expect(mercury.textContent).toContain("$50,000.00 available");
    const hide = [...mercury.querySelectorAll("button")].find(b => b.textContent?.includes("Hide balances"))!;
    act(() => hide.click());
    expect(mercury.textContent).not.toContain("$50,123.45");
    // Clicking a hidden amount also reveals them.
    const hidden = [...mercury.querySelectorAll("button")].find(b => b.textContent === "••••••")!;
    act(() => hidden.click());
    expect(mercury.textContent).toContain("$50,123.45");
    const sync = [...mercury.querySelectorAll("button")].find(b => b.textContent?.includes("Sync now"))!;
    act(() => sync.click());
    expect(h.onSync).toHaveBeenCalledWith("mercury");
  });

  it("shows Link from Infisical switched off, with the setup steps, when Infisical isn't set up", () => {
    const h = handlers();
    const onLinkInfisical = vi.fn();
    act(() => root.render(
      <FinancePanel connections={[]} accounts={[]} {...h} onLinkInfisical={onLinkInfisical}
        infisical={{ configured: false, setupSteps: ["Put the five INFISICAL_* values in the .env."], secrets: [] }} />,
    ));
    const mercury = container.querySelector('[data-finance-provider="mercury"]')!;
    const block = mercury.querySelector('[data-finance-infisical="not-configured"]')!;
    expect(block.textContent).toContain("Infisical isn't set up on this Paperclip yet");
    expect(block.textContent).toContain("INFISICAL_* values");
    const button = [...block.querySelectorAll("button")].find(b => b.textContent?.includes("Link from Infisical"))!;
    expect(button.disabled).toBe(true);
    // SimpleFIN gets no Infisical option.
    expect(container.querySelector('[data-finance-provider="simplefin"] [data-finance-infisical]')).toBeNull();
  });

  it("links Mercury to the picked Infisical secret, preselecting the Mercury one", () => {
    const h = handlers();
    const onLinkInfisical = vi.fn();
    act(() => root.render(
      <FinancePanel connections={[]} accounts={[]} {...h} onLinkInfisical={onLinkInfisical}
        infisical={{ configured: true, setupSteps: [], secrets: [
          { externalRef: "infisical://p/prod/OTHER_KEY", name: "OTHER_KEY", path: "/OTHER_KEY" },
          { externalRef: "infisical://p/prod/finance/MERCURY_API_TOKEN", name: "MERCURY_API_TOKEN", path: "/finance/MERCURY_API_TOKEN" },
        ] }} />,
    ));
    const select = container.querySelector<HTMLSelectElement>('select[aria-label="Mercury token in Infisical"]')!;
    expect(select.value).toBe("infisical://p/prod/finance/MERCURY_API_TOKEN");
    act(() => select.form!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })));
    expect(onLinkInfisical).toHaveBeenCalledWith("infisical://p/prod/finance/MERCURY_API_TOKEN");
    expect(h.onConnect).not.toHaveBeenCalled();
  });

  it("has separate Work and Personal Mercury cards, tags their accounts and links each to its own Infisical secret", () => {
    const h = handlers();
    const onLinkInfisical = vi.fn();
    const personalAccount: FinanceAccount = { ...account, id: "a2", provider: "mercury_personal", name: "Personal Checking" };
    act(() => root.render(
      <FinancePanel
        connections={[
          status({ provider: "mercury", connected: true, lastSyncedAt: new Date().toISOString(), accountCount: 1 }),
        ]}
        accounts={[account, personalAccount]}
        {...h}
        onLinkInfisical={onLinkInfisical}
        infisical={{ configured: true, setupSteps: [], secrets: [
          { externalRef: "infisical://p/prod/finance/MERCURY_API_TOKEN", name: "MERCURY_API_TOKEN", path: "/finance/MERCURY_API_TOKEN" },
          { externalRef: "infisical://p/prod/finance/MERCURY_PERSONAL_TOKEN", name: "MERCURY_PERSONAL_TOKEN", path: "/finance/MERCURY_PERSONAL_TOKEN" },
        ] }}
      />,
    ));
    const work = container.querySelector('[data-finance-provider="mercury"]')!;
    const personal = container.querySelector('[data-finance-provider="mercury_personal"]')!;
    expect(work.textContent).toContain("Mercury · Work");
    expect(personal.textContent).toContain("Mercury · Personal");
    expect(work.querySelector('[data-finance-account-tag="Work"]')?.textContent).toBe("Work");

    const input = personal.querySelector<HTMLInputElement>('input[aria-label="Mercury Personal read-only API token"]')!;
    act(() => setInput(input, "secret-token:invented-personal"));
    act(() => input.form!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })));
    expect(h.onConnect).toHaveBeenCalledWith("mercury_personal", "secret-token:invented-personal");

    const select = personal.querySelector<HTMLSelectElement>('select[aria-label="Mercury Personal token in Infisical"]')!;
    expect(select.value).toBe("infisical://p/prod/finance/MERCURY_PERSONAL_TOKEN");
    act(() => select.form!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })));
    expect(onLinkInfisical).toHaveBeenCalledWith("infisical://p/prod/finance/MERCURY_PERSONAL_TOKEN", "mercury_personal");
  });

  it("formats status lines and money", () => {
    expect(financeStatusLine(undefined)).toBe("Not connected");
    expect(financeStatusLine(status({ connected: true, lastError: "x" }))).toMatch(/^Last sync failed/);
    expect(formatMoney("-842.19", "USD")).toBe("-$842.19");
    expect(formatMoney(null, "USD")).toBe("—");
  });
});
