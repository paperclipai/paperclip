// @vitest-environment jsdom

import { createRoot, type Root } from "react-dom/client";
import { flushSync } from "react-dom";
import { afterEach, describe, expect, it, vi } from "vitest";

import type React from "react";
import {
  LocalProviderLoginInstructions,
  OnboardingLoginCard,
  OnboardingCardField,
  ProviderSubscriptionCard,
  OnboardingLoginCodeRow,
  onboardingCardInputClass,
  resolveLocalLoginPrimaryAction,
  WAITING_HELP_DELAY_MS,
} from "./AdapterLoginChrome";
import { isBlockedFromReplay, replayLeaks } from "@/lib/analytics/replay-recording.test-utils";

/**
 * The connect step's canvas holds one of two cards, and the credential switch
 * above trades between them. They are two answers to one question, so they have
 * to be built the same way — and the last time they were only *matched*, by
 * restating each other's measurements, they drifted the moment one was redrawn.
 *
 * These tests pin the sharing rather than the appearance. A colour or a radius
 * is the design's to change; what must not change is that both cards get it
 * from the same declaration.
 */

// eslint-disable-next-line @typescript-eslint/no-explicit-any
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

async function act(callback: () => void | Promise<void>) {
  let result: void | Promise<void> = undefined;
  flushSync(() => {
    result = callback();
  });
  await result;
}

let roots: Root[] = [];

afterEach(async () => {
  for (const root of roots) {
    await act(async () => root.unmount());
  }
  roots = [];
  document.body.innerHTML = "";
});

async function render(node: React.ReactNode): Promise<HTMLElement> {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  roots.push(root);
  await act(async () => root.render(node));
  return container;
}

describe("the connect step's cards", () => {
  let container: HTMLDivElement;
  let root: Root | null = null;

  afterEach(() => {
    if (root) flushSync(() => root!.unmount());
    root = null;
    document.body.innerHTML = "";
  });

  function render(node: React.ReactNode) {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    flushSync(() => root!.render(node));
  }

  it.each([
    ["submitted_code", "Claude", "Waiting for code…"],
    ["displayed_code", "OpenAI", "Waiting…"],
  ] as const)("keeps waiting and retry inside the %s card", (mode, providerName, waitingLabel) => {
    const open = vi.fn();
    const reopen = vi.fn();
    const retry = vi.fn();
    const card = (failure?: "expired") => (
      <ProviderSubscriptionCard providerName={providerName} mode={mode} failure={failure}
        authorizationUrl="https://example.test/login" onOpenAuthorization={open} onReopenAuthorization={reopen} onRetry={retry}>
        {failure ? null : <input aria-label="Code" />}
      </ProviderSubscriptionCard>
    );
    render(card());
    const signInLink = container.querySelector("a");
    expect(signInLink?.textContent).toBe("Sign in");
    expect(signInLink?.href).toBe("https://example.test/login");
    expect(signInLink?.target).toBe("_blank");
    expect(signInLink?.relList.contains("noopener")).toBe(true);
    expect(signInLink?.relList.contains("noreferrer")).toBe(true);
    const openClick = new MouseEvent("click", { bubbles: true, cancelable: true });
    flushSync(() => { signInLink!.dispatchEvent(openClick); });
    expect(openClick.defaultPrevented).toBe(false);
    expect(open).toHaveBeenCalledOnce();
    expect(container.querySelector("button")?.disabled).toBe(true);
    expect(container.textContent).toContain(waitingLabel);
    expect(container.querySelector("input")?.disabled).toBe(false);
    const reopenLink = container.querySelector("a");
    expect(reopenLink?.textContent).toBe("Open sign-in link again");
    expect(reopenLink?.href).toBe("https://example.test/login");
    expect(reopenLink?.target).toBe("_blank");
    expect(reopenLink?.relList.contains("noreferrer")).toBe(true);
    expect(reopen).not.toHaveBeenCalled();
    const click = new MouseEvent("click", { bubbles: true, cancelable: true });
    reopenLink!.dispatchEvent(click);
    expect(click.defaultPrevented).toBe(false);
    expect(reopen).toHaveBeenCalledOnce();
    const middleClick = new MouseEvent("auxclick", { button: 1, bubbles: true, cancelable: true });
    reopenLink!.dispatchEvent(middleClick);
    expect(middleClick.defaultPrevented).toBe(false);
    expect(reopen).toHaveBeenCalledTimes(2);
    expect(open).toHaveBeenCalledOnce();
    flushSync(() => root!.render(card("expired")));
    expect(container.textContent).toContain("Your setup is saved.");
    const button = container.querySelector("button")!;
    expect(button.textContent).toBe("Retry sign in");
    button.click();
    expect(retry).toHaveBeenCalledOnce();
    flushSync(() => root!.render(card()));
    expect(container.querySelector("a")?.textContent).toBe("Sign in");
  });

  it("opens OpenAI device sign-in and offers the same URL as a native link", () => {
    const authorizationUrl = "https://auth.example.test/device";
    const onAuthorizationOpened = vi.fn();
    render(
      <LocalProviderLoginInstructions
        adapterType="codex_local"
        onAuthorizationOpened={onAuthorizationOpened}
        login={{ authorizationUrl, code: "WXYZ-1234", preparing: false, error: null, retry: vi.fn() }}
      />,
    );
    const signInLink = container.querySelector("a");
    expect(signInLink?.textContent).toBe("Sign in");
    expect(signInLink?.href).toBe(authorizationUrl);
    expect(signInLink?.target).toBe("_blank");
    expect(signInLink?.relList.contains("noopener")).toBe(true);
    expect(signInLink?.relList.contains("noreferrer")).toBe(true);
    flushSync(() => signInLink!.click());
    expect(onAuthorizationOpened).toHaveBeenCalledOnce();
    const link = container.querySelector("a");
    expect(link?.textContent).toBe("Open sign-in link again");
    expect(link?.href).toBe(authorizationUrl);
    expect(link?.target).toBe("_blank");
    expect(container.textContent).toContain("WXYZ-1234");
    link!.click();
    expect(onAuthorizationOpened).toHaveBeenCalledTimes(2);
  });

  it("shows a recovery action after waiting for WAITING_HELP_DELAY_MS", () => {
    vi.useFakeTimers();
    const refresh = vi.fn();
    try {
      render(
        <ProviderSubscriptionCard
          providerName="OpenAI"
          mode="displayed_code"
          authorizationUrl="https://example.test/login"
          onOpenAuthorization={() => {}}
          onRefresh={refresh}
        >
          {null}
        </ProviderSubscriptionCard>,
      );
      flushSync(() => container.querySelector("a")!.click());
      expect(container.textContent).not.toContain("Get a new link");
      flushSync(() => {
        vi.advanceTimersByTime(WAITING_HELP_DELAY_MS);
      });
      const retryButton = [...container.querySelectorAll("button")].find((b) => b.textContent === "Get a new link");
      expect(retryButton).toBeTruthy();
      flushSync(() => retryButton!.click());
      expect(refresh).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });

  it("gives every card field the same input, from one declaration", () => {
    // The step asks for three different things in this row — a browser code, a
    // key — and they sit one toggle apart in the same canvas, so a divergence
    // between them is visible by flipping a switch. Sharing the declaration is
    // what stops that; this is the assertion that the sharing is real.
    render(
      <>
        <OnboardingCardField value="" onChange={() => {}} onSubmit={() => {}} />
        <OnboardingCardField
          label="API key"
          placeholder="Enter API key here"
          masked
          value=""
          onChange={() => {}}
          onSubmit={() => {}}
        />
      </>,
    );

    const [code, key] = [...container.querySelectorAll("input")];
    expect(code!.className).toBe(onboardingCardInputClass);
    expect(key!.className).toBe(code!.className);
  });

  it("masks only when asked", () => {
    // The primitive leaves the choice to each card rather than guessing from
    // the label. The key card asks, and so does the Claude card for its code —
    // that call site is pinned by the wizard's paste test. What this pins is
    // that asking is what does it, and that not asking shows the value.
    render(
      <>
        <OnboardingCardField value="" onChange={() => {}} onSubmit={() => {}} />
        <OnboardingCardField
          label="API key"
          masked
          value=""
          onChange={() => {}}
          onSubmit={() => {}}
        />
      </>,
    );

    const [code, key] = [...container.querySelectorAll("input")];
    expect(code!.getAttribute("type")).toBe("text");
    expect(code!.getAttribute("aria-label")).toBe("Authorization code");
    expect(key!.getAttribute("type")).toBe("password");
    expect(key!.getAttribute("aria-label")).toBe("API key");
  });

  it("associates a field with its optional description", () => {
    render(
      <>
        <OnboardingCardField description="Account details" value="" onChange={() => {}} onSubmit={() => {}} />
        <OnboardingCardField value="" onChange={() => {}} onSubmit={() => {}} />
      </>,
    );

    const [described, plain] = container.querySelectorAll("input");
    const descriptionId = described!.getAttribute("aria-describedby");
    expect(document.getElementById(descriptionId ?? "")?.textContent).toBe("Account details");
    expect(plain!.hasAttribute("aria-describedby")).toBe(false);
  });

  it.each([false, true])("shares the dialog sizing rule across card layouts (loading=%s)", (loading) => {
    render(<>
      <OnboardingLoginCard instruction="Enter API key" loading={loading}><input /></OnboardingLoginCard>
      <OnboardingLoginCard instruction="Sign in" revealTogether loading={loading}><button>Sign in</button></OnboardingLoginCard>
    </>);
    expect(Array.from(container.children).every(card => card.matches("[data-login-card]"))).toBe(true);
    expect(container.children).toHaveLength(2);
  });

  it("holds one height across the card's waiting and ready states", () => {
    // The card opens on a spinner and then fills. Both states share a floor, so
    // the footer below is pushed down once for one event rather than twice —
    // the loaded card growing into place would be a second shove.
    render(
      <OnboardingLoginCard loading instruction="Starting…">
        <div />
      </OnboardingLoginCard>,
    );
    const waiting = container.firstElementChild!.className;

    flushSync(() => root!.unmount());
    root = null;
    document.body.innerHTML = "";
    render(
      <OnboardingLoginCard instruction="Ready">
        <OnboardingCardField value="" onChange={() => {}} onSubmit={() => {}} />
      </OnboardingLoginCard>,
    );
    const ready = container.firstElementChild!.className;

    expect(waiting).toContain("min-h-(--sz-108px)");
    expect(ready).toContain("min-h-(--sz-108px)");
  });
});

/**
 * The displayed-code card puts the code on the clipboard the moment it is
 * readable, so the customer can paste it wherever they are being asked for it
 * without reaching for the button. That convenience is only worth anything if
 * it actually happened — a card claiming "Copied!" over an empty clipboard is
 * worse than one that never claimed it, because the customer stops checking.
 */
describe("the displayed code's auto-copy", () => {
  function stubClipboard() {
    const writeText = vi.fn(async () => {});
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText },
    });
    return writeText;
  }

  function stubFocus(focused: boolean) {
    const original = document.hasFocus;
    document.hasFocus = () => focused;
    return () => {
      document.hasFocus = original;
    };
  }

  afterEach(() => {
    Reflect.deleteProperty(navigator, "clipboard");
  });

  it("writes nothing when there is no code yet", async () => {
    // The row renders before the server's one-time prompt carries a value on
    // some paths. The latch used to be taken on that first run, so the copy
    // that mattered never ran and the clipboard kept whatever it already had.
    const writeText = stubClipboard();
    const restore = stubFocus(true);
    try {
      await render(<OnboardingLoginCodeRow code="" autoCopy />);
      expect(writeText).not.toHaveBeenCalled();
    } finally {
      restore();
    }
  });

  it("copies the code once it arrives", async () => {
    const writeText = stubClipboard();
    const restore = stubFocus(true);
    try {
      await render(<OnboardingLoginCodeRow code="WFK7-4GA3U" autoCopy />);
      expect(writeText).toHaveBeenCalledWith("WFK7-4GA3U");
    } finally {
      restore();
    }
  });

  it("asks once while a write is still in flight", async () => {
    // The success latch is only taken when the write resolves, so it cannot
    // also mean "already running" — without a separate guard a focus event
    // arriving mid-write started a second attempt.
    let settle: () => void = () => {};
    const writeText = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          settle = resolve;
        }),
    );
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText },
    });
    const restore = stubFocus(true);
    try {
      await render(<OnboardingLoginCodeRow code="WFK7-4GA3U" autoCopy />);
      expect(writeText).toHaveBeenCalledTimes(1);

      await act(async () => {
        window.dispatchEvent(new Event("focus"));
        window.dispatchEvent(new Event("focus"));
      });
      expect(writeText).toHaveBeenCalledTimes(1);

      await act(async () => {
        settle();
      });
    } finally {
      restore();
    }
  });

  it("waits for the document rather than spending its one attempt unfocused", async () => {
    // A write from an unfocused document is refused, and the first attempt is
    // the most likely to be refused, since it fires while the card is still
    // arriving. Latching before the attempt made that refusal permanent.
    const writeText = stubClipboard();
    const restore = stubFocus(false);
    try {
      await render(<OnboardingLoginCodeRow code="WFK7-4GA3U" autoCopy />);
      expect(writeText).not.toHaveBeenCalled();

      document.hasFocus = () => true;
      await act(async () => {
        window.dispatchEvent(new Event("focus"));
      });
      expect(writeText).toHaveBeenCalledWith("WFK7-4GA3U");
    } finally {
      restore();
    }
  });
});

describe("session replay", () => {
  const login = { preparing: false, error: null, retry: vi.fn() };

  it("blocks the one-time login code", async () => {
    await render(<OnboardingLoginCodeRow code="QZRT-77XKV" />);
    expect(isBlockedFromReplay("QZRT-77XKV", document.body)).toBe(true);
  });

  it("blocks the displayed device code in the provider sign-in card", async () => {
    await render(<LocalProviderLoginInstructions adapterType="codex_local" login={{ ...login, authorizationUrl: "https://auth.example.test/device", code: "MNPL-48WQD" }} />);
    expect(isBlockedFromReplay("MNPL-48WQD", document.body)).toBe(true);
  });

  it("shows Grok's Cursor-hosted sign-in as a browser sign-in card with no terminal command", async () => {
    const url = "https://cursor.com/api/auth/login?redirect_uri=%2FloginDeepControl";
    const container = await render(<LocalProviderLoginInstructions adapterType="grok_local" login={{ ...login, authorizationUrl: url }} />);
    const signInLink = container.querySelector<HTMLAnchorElement>(`a[href="${url}"]`);
    expect(signInLink?.textContent?.trim()).toBe("Sign in");
    expect(signInLink?.getAttribute("target")).toBe("_blank");
    expect(signInLink?.getAttribute("rel")).toContain("noreferrer");
    await act(() => signInLink!.click());
    expect(container.querySelector(`a[href="${url}"]`)?.textContent).toBe("Open sign-in link again");
    expect(container.textContent).toContain("Finish signing in in the browser window, then return here.");
    expect(container.textContent).not.toMatch(/terminal|grok login/);
  });

  it("blocks Grok's displayed device code", async () => {
    await render(<LocalProviderLoginInstructions adapterType="grok_local" login={{ ...login, authorizationUrl: "https://accounts.x.ai/oauth2/device?user_code=VXMR-9182", code: "VXMR-9182" }} />);
    expect(isBlockedFromReplay("VXMR-9182", document.body)).toBe(true);
  });

  it("masks the signed-in account label", async () => {
    await render(<LocalProviderLoginInstructions adapterType="claude_local" login={{ ...login, status: "ready", accountLabel: "hollis.brennan@example.test" }} />);
    expect(replayLeaks("hollis.brennan@example.test", document.body)).toEqual({ rendered: true, recorded: false });
  });

  it("blocks hosted Google redirect input from session replay and preserves retryable errors", async () => {
    const submitCode = vi.fn().mockRejectedValueOnce(new Error("The pasted URL does not match this Google sign-in attempt.")).mockResolvedValueOnce(undefined);
    const container = await render(
      <LocalProviderLoginInstructions
        adapterType="antigravity_runtime"
        hostedRedirect
        login={{
          ...login,
          authorizationUrl: "https://accounts.google.com/o/oauth2/v2/auth?state=test-state",
          submitCode,
        }}
      />,
    );
    const signInLink = container.querySelector<HTMLAnchorElement>(
      'a[href="https://accounts.google.com/o/oauth2/v2/auth?state=test-state"]',
    );
    expect(signInLink?.textContent?.trim()).toBe("Sign in");
    expect(signInLink!.getAttribute("target")).toBe("_blank");
    expect(signInLink!.getAttribute("rel")).toContain("noreferrer");
    await act(() => signInLink!.click());
    const link = container.querySelector('a[href="https://accounts.google.com/o/oauth2/v2/auth?state=test-state"]') as HTMLAnchorElement | null;
    expect(link).not.toBeNull();
    expect(link!.getAttribute("target")).toBe("_blank");
    expect(link!.getAttribute("rel")).toContain("noreferrer");
    expect(container.textContent).toContain("Sign into your Antigravity account");
    expect(container.textContent).toContain("authorization code or callback URL");

    const input = container.querySelector('input[aria-label="Antigravity authorization code or callback URL"]') as HTMLInputElement | null;
    expect(input).not.toBeNull();
    expect(input!.getAttribute("autocomplete")).toBe("off");
    expect(input!.getAttribute("spellcheck")).toBe("false");
    expect(input!.className).toContain("ph-mask");
    expect(input!.className).toContain("ph-no-capture");

    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "http://127.0.0.1:41234/?state=bad&code=abc");
      input!.dispatchEvent(new Event("input", { bubbles: true }));
    });
    const submitButton = Array.from(container.querySelectorAll("button")).find(b => b.textContent === "Submit") as HTMLButtonElement;
    await act(async () => { submitButton.click(); });
    await vi.waitFor(() => expect(container.querySelector('[role="alert"]')?.textContent).toContain("does not match"));
    expect(submitCode).toHaveBeenCalledWith("http://127.0.0.1:41234/?state=bad&code=abc");
    // Input stays open after a retryable bad paste.
    const retryInput = container.querySelector('input[aria-label="Antigravity authorization code or callback URL"]') as HTMLInputElement | null;
    expect(retryInput).not.toBeNull();

    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(retryInput, "http://127.0.0.1:41234/?state=good&code=xyz");
      retryInput!.dispatchEvent(new Event("input", { bubbles: true }));
    });
    const retrySubmit = Array.from(container.querySelectorAll("button")).find(b => b.textContent === "Submit") as HTMLButtonElement;
    await act(async () => { retrySubmit.click(); });
    await vi.waitFor(() => expect(container.textContent).toContain("Finishing sign-in"));
    expect(submitCode).toHaveBeenCalledWith("http://127.0.0.1:41234/?state=good&code=xyz");
  });

  it("prompts for an authorization code with a Submit button for antigravity.google/oauth-callback", async () => {
    const submitCode = vi.fn().mockResolvedValueOnce(undefined);
    const container = await render(
      <LocalProviderLoginInstructions
        adapterType="antigravity_runtime"
        hostedRedirect
        login={{
          ...login,
          authorizationUrl: "https://accounts.google.com/o/oauth2/auth?redirect_uri=https%3A%2F%2Fantigravity.google%2Foauth-callback&state=test-state",
          submitCode,
        }}
      />,
    );
    expect(container.textContent).toContain("Sign into your Antigravity account");
    expect(container.textContent).toContain("paste the authorization code");
    const input = container.querySelector('input[aria-label="Antigravity authorization code"]') as HTMLInputElement | null;
    expect(input).not.toBeNull();
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "4/0code-value");
      input!.dispatchEvent(new Event("input", { bubbles: true }));
    });
    const submitButton = Array.from(container.querySelectorAll("button")).find(b => b.textContent === "Submit") as HTMLButtonElement | undefined;
    expect(submitButton).toBeDefined();
    await act(async () => { submitButton!.click(); });
    expect(submitCode).toHaveBeenCalledWith("4/0code-value");
  });

  it("validates and normalizes pasted Claude codes in LocalProviderLoginInstructions", async () => {
    const submitCode = vi.fn(async () => {});
    const container = await render(
      <LocalProviderLoginInstructions
        adapterType="claude_local"
        login={{
          ...login,
          authorizationUrl: "https://claude.ai/oauth/authorize?IQ2RDWoHouqywHRo76dCv-ms1Qxya8PGzuNNvHH1OX8o",
          submitCode,
        }}
      />,
    );
    const input = container.querySelector('input[aria-label="Authorization code"]') as HTMLInputElement;
    expect(input).not.toBeNull();

    // Invalid input with spaces shows an inline alert without calling submitCode.
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "not a valid code");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    const submitButton = Array.from(container.querySelectorAll("button")).find(b => b.textContent === "Submit code") as HTMLButtonElement;
    await act(async () => { submitButton.click(); });
    expect(submitCode).not.toHaveBeenCalled();
    expect(container.querySelector('[role="alert"]')?.textContent).toContain("doesn’t look like an authorization code");

    // Pasting a full callback URL normalizes to code#state before submitting.
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(
        input,
        "https://platform.claude.com/oauth/code/callback?code=abc123&state=xyz789",
      );
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => { submitButton.click(); });
    expect(submitCode).toHaveBeenCalledWith("abc123#xyz789");
  });

  it("keeps the direct local Antigravity prompt without a paste field when hostedRedirect is false", async () => {
    const container = await render(
      <LocalProviderLoginInstructions
        adapterType="antigravity_runtime"
        hostedRedirect={false}
        login={{
          ...login,
          authorizationUrl: "https://accounts.google.com/o/oauth2/v2/auth?state=local-state",
        }}
      />,
    );
    expect(container.querySelector('input[aria-label="Antigravity authorization code or callback URL"]')).toBeNull();
    expect(container.textContent).toContain("Finish signing in in the Antigravity browser window");
  });

  it("hides the inline error retry link only when primaryHandlesRetry is enabled", async () => {
    const failedLogin = {
      ...login,
      isolated: true,
      status: "expired" as const,
      error: "Google sign-in did not complete. Start sign-in again.",
    };
    const standalone = await render(
      <LocalProviderLoginInstructions adapterType="antigravity_runtime" hostedRedirect login={failedLogin} />,
    );
    expect(standalone.textContent).toContain("Retry sign in");

    const footerOwned = await render(
      <LocalProviderLoginInstructions adapterType="antigravity_runtime" hostedRedirect primaryHandlesRetry login={failedLogin} />,
    );
    expect(footerOwned.textContent).toContain("Google sign-in did not complete.");
    expect(Array.from(footerOwned.querySelectorAll("button")).find(b => b.textContent?.trim() === "Retry sign in")).toBeUndefined();
  });

  it("maps local/hosted sign-in state to the expected primary footer CTA", () => {
    expect(resolveLocalLoginPrimaryAction({
      adapterType: "antigravity_runtime",
      login: { isolated: true, preparing: true, status: null, error: null },
    })).toEqual({ kind: "preparing", label: "Preparing sign-in…", icon: "spinner", disabled: true });

    expect(resolveLocalLoginPrimaryAction({
      adapterType: "antigravity_runtime",
      login: { isolated: true, preparing: false, status: "expired", error: "Google sign-in did not complete. Start sign-in again." },
    })).toEqual({ kind: "retry", label: "Start sign in", icon: "arrow", disabled: false });

    expect(resolveLocalLoginPrimaryAction({
      adapterType: "antigravity_runtime",
      login: { isolated: true, preparing: false, status: "sign_in_required", authorizationUrl: "https://accounts.google.com/o/oauth2/v2/auth", error: null },
    })).toEqual({ kind: "open_sign_in", label: "Sign in to Antigravity", icon: "none", disabled: false, url: "https://accounts.google.com/o/oauth2/v2/auth" });

    expect(resolveLocalLoginPrimaryAction({
      adapterType: "antigravity_runtime",
      login: { isolated: true, preparing: false, status: "sign_in_required", authorizationUrl: "https://accounts.google.com/o/oauth2/v2/auth", error: null },
      submitting: true,
    })).toEqual({ kind: "connecting", label: "Connecting", icon: "spinner", disabled: true });

    expect(resolveLocalLoginPrimaryAction({
      adapterType: "antigravity_runtime",
      login: { isolated: true, preparing: false, status: "sign_in_required", authorizationUrl: "javascript:alert(1)", error: null },
    })).toEqual({ kind: "waiting", label: "Connect", icon: "arrow", disabled: true });

    expect(resolveLocalLoginPrimaryAction({
      adapterType: "antigravity_runtime",
      login: { isolated: true, preparing: false, status: "ready", error: null },
    })).toBeNull();
  });

  it("omits the inline sign-in card anchor when authorizationUrl is not http(s)", async () => {
    const container = await render(
      <LocalProviderLoginInstructions
        adapterType="antigravity_runtime"
        hostedRedirect
        login={{
          ...login,
          authorizationUrl: "javascript:alert(1)",
        }}
      />,
    );
    expect(container.querySelector("a")).toBeNull();
  });

  it("renders the Use existing login button when canUseExistingLogin is true", async () => {
    const useExistingLogin = vi.fn().mockResolvedValue(undefined);
    const container = await render(
      <LocalProviderLoginInstructions
        adapterType="claude_local"
        login={{
          ...login,
          canUseExistingLogin: true,
          useExistingLogin,
        }}
      />,
    );
    const button = Array.from(container.querySelectorAll("button")).find((b) => b.textContent === "Use existing login");
    expect(button).not.toBeUndefined();
    button!.click();
    expect(useExistingLogin).toHaveBeenCalledTimes(1);
  });

  it("renders Use existing login in the onboarding retry card and shows Checking existing login? when busy", async () => {
    const useExistingLogin = vi.fn().mockResolvedValue(undefined);
    const container = await render(
        <LocalProviderLoginInstructions
          adapterType="claude_local"
          login={{
            ...login,
            error: "Browser sign-in failed",
            canUseExistingLogin: true,
            useExistingLogin,
          }}
        />
,
    );
    const button = Array.from(container.querySelectorAll("button")).find((b) => b.textContent === "Use existing login");
    expect(button).not.toBeUndefined();
    expect(button!.disabled).toBe(false);
    button!.click();
    expect(useExistingLogin).toHaveBeenCalledTimes(1);

    const busyContainer = await render(
        <LocalProviderLoginInstructions
          adapterType="claude_local"
          login={{
            ...login,
            error: "Browser sign-in failed",
            canUseExistingLogin: true,
            usingExistingLogin: true,
            useExistingLogin,
          }}
        />
,
    );
    const busyButton = Array.from(busyContainer.querySelectorAll("button")).find((b) => b.textContent?.includes("Checking existing login"));
    expect(busyButton).not.toBeUndefined();
    expect(busyButton!.disabled).toBe(true);
  });
});
