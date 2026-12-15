// @vitest-environment jsdom
import { StrictMode } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useLocalAiLogin } from "./useLocalAiLogin";
import { LocalProviderLoginInstructions, WAITING_HELP_DELAY_MS } from "../AdapterLoginChrome";

const api = vi.hoisted(() => ({ startLocalLogin: vi.fn(), checkLocalLogin: vi.fn(), submitLocalLoginCode: vi.fn(), cancelLocalLogin: vi.fn(), connectLocal: vi.fn(), useExistingLocalLogin: vi.fn() }));
vi.mock("@/api/ai-connections", () => ({ aiConnectionsApi: api }));
let root: ReturnType<typeof createRoot>;
let host: HTMLDivElement;
beforeEach(() => {
  vi.resetAllMocks();
  api.startLocalLogin.mockImplementation(async () => ({ sessionId: "attempt-1", expiresAt: "2099-01-01T00:00:00Z" }));
  api.checkLocalLogin.mockResolvedValue({ status: "sign_in_required", authorizationUrl: "https://auth.openai.com/codex/device", code: "ABCD-12345" });
  api.submitLocalLoginCode.mockResolvedValue({ ok: true });
  api.cancelLocalLogin.mockResolvedValue({});
  api.connectLocal.mockResolvedValue({ connectionId: "connection", grantId: "grant" });
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
});
afterEach(() => { flushSync(() => root.unmount()); host.remove(); });
function Harness({ name = "Account", provider = "openai", enabled = true, hostedRedirect = false }: { name?: string; provider?: "anthropic" | "openai" | "google"; enabled?: boolean; hostedRedirect?: boolean }) {
  const login = useLocalAiLogin("company", { provider, method: "subscription", name, ownership: "personal", agentIds: [], allAgents: true }, enabled);
  const adapterType = provider === "google" ? "antigravity_runtime" : provider === "anthropic" ? "claude_local" : "codex_local";
  return <><LocalProviderLoginInstructions adapterType={adapterType} hostedRedirect={hostedRedirect} login={login} /><button onClick={() => void login.connect()}>Connect</button><button onClick={login.retry}>Retry</button><button onClick={login.cancel}>Back</button></>;
}
it("checks once under StrictMode, preserves renaming and navigation, and cancels only on explicit retry", async () => {
  flushSync(() => root.render(<StrictMode><Harness name="First name" /></StrictMode>));
  await vi.waitFor(() => expect(host.textContent).toContain("ABCD-12345"));
  expect(api.startLocalLogin).toHaveBeenCalledTimes(1);
  expect(api.checkLocalLogin).toHaveBeenCalledTimes(1);
  expect(api.cancelLocalLogin).not.toHaveBeenCalled();
  flushSync(() => root.render(<StrictMode><Harness name="Renamed" /></StrictMode>));
  expect(api.startLocalLogin).toHaveBeenCalledTimes(1);
  flushSync(() => root.render(<StrictMode><Harness name="Renamed" enabled={false} /></StrictMode>));
  flushSync(() => root.render(<StrictMode><Harness name="Renamed" /></StrictMode>));
  await vi.waitFor(() => expect(host.textContent).toContain("ABCD-12345"));
  expect(api.cancelLocalLogin).not.toHaveBeenCalled();
  flushSync(() => Array.from(host.querySelectorAll('button')).find(b => b.textContent === 'Connect')!.click());
  await vi.waitFor(() => expect(api.connectLocal).toHaveBeenCalledWith("company", expect.objectContaining({ name: "Renamed", localSessionId: "attempt-1" })));
  expect(host.textContent).not.toContain("Restart sign-in");
  flushSync(() => Array.from(host.querySelectorAll('button')).find(b => b.textContent === 'Retry')!.click());
  await vi.waitFor(() => expect(api.startLocalLogin).toHaveBeenCalledTimes(2));
  expect(api.cancelLocalLogin).toHaveBeenCalledTimes(1);
  expect(api.cancelLocalLogin.mock.invocationCallOrder[0]).toBeLessThan(api.startLocalLogin.mock.invocationCallOrder[1]);
});
it.each(["anthropic", "openai"] as const)("keeps the %s authorization card clean until recovery is needed", async provider => {
  vi.useFakeTimers();
  try {
    api.checkLocalLogin.mockResolvedValue({ status: "sign_in_required" });
    flushSync(() => root.render(<Harness provider={provider} />));
    await vi.waitFor(() => expect(host.textContent).toContain("Preparing browser sign-in"));
    expect(host.textContent).not.toContain("Restart sign-in");
    expect(api.startLocalLogin).toHaveBeenCalledTimes(1);

    api.checkLocalLogin.mockResolvedValue({ status: "sign_in_required", authorizationUrl: "https://example.test/authorize", code: "ABCD-12345" });
    window.dispatchEvent(new Event("focus"));
    await vi.waitFor(() => expect(Array.from(host.querySelectorAll("a")).find(a => a.textContent?.trim() === "Sign in")).toBeTruthy());
    if (provider === "anthropic") expect(host.querySelector('input[aria-label="Authorization code"]')).not.toBeNull();
    else expect(host.textContent).toContain("ABCD-12345");
    expect(host.textContent).not.toContain("Restart sign-in");
    expect(host.textContent).not.toContain("Get a new link");

    const signIn = Array.from(host.querySelectorAll("a")).find(a => a.textContent?.trim() === "Sign in")!;
    flushSync(() => signIn.click());
    flushSync(() => { vi.advanceTimersByTime(WAITING_HELP_DELAY_MS); });
    const getNewLink = Array.from(host.querySelectorAll("button")).find(button => button.textContent === "Get a new link");
    expect(getNewLink).toBeTruthy();

    api.checkLocalLogin.mockResolvedValue({ status: "sign_in_required" });
    flushSync(() => getNewLink!.click());
    await vi.waitFor(() => expect(api.startLocalLogin).toHaveBeenCalledTimes(2));
    await vi.waitFor(() => expect(host.textContent).toContain("Preparing browser sign-in"));
    expect(host.textContent).not.toContain("Restart sign-in");
    expect(api.cancelLocalLogin).toHaveBeenCalledTimes(1);
  } finally {
    vi.useRealTimers();
  }
});

it.each(["anthropic", "openai"] as const)("detects an already-signed-in %s account before showing instructions, and does not save it until Connect", async provider => {
  api.checkLocalLogin.mockResolvedValue({ status: "ready" });
  flushSync(() => root.render(<Harness provider={provider} />));
  expect(host.textContent).toContain("Preparing sign-in");
  await vi.waitFor(() => expect(host.textContent).toContain("is signed in"));
  expect(host.textContent).not.toContain("Run this in a terminal");
  expect(api.connectLocal).not.toHaveBeenCalled();
  expect(api.startLocalLogin).toHaveBeenCalledTimes(1);
});
it("detects browser completion on focus without needing a Connect attempt", async () => {
  flushSync(() => root.render(<Harness />));
  await vi.waitFor(() => expect(host.textContent).toContain("ABCD-12345"));
  api.checkLocalLogin.mockResolvedValue({ status: "ready" });
  window.dispatchEvent(new Event('focus'));
  await vi.waitFor(() => expect(host.textContent).toContain("is signed in"));
  expect(host.textContent).not.toContain("ABCD-12345");
  expect(api.connectLocal).not.toHaveBeenCalled();
});
it("keeps a browser sign-in attempt alive after leaving the page", async () => {
  flushSync(() => root.render(<Harness />));
  await vi.waitFor(() => expect(host.textContent).toContain("ABCD-12345"));
  flushSync(() => root.render(<div>Another page</div>));
  await new Promise(resolve => setTimeout(resolve, 10));
  expect(api.cancelLocalLogin).not.toHaveBeenCalled();
  const checks = api.checkLocalLogin.mock.calls.length;
  window.dispatchEvent(new Event('focus'));
  expect(api.checkLocalLogin).toHaveBeenCalledTimes(checks);
});

it("explicit retry can replace an attempt opened in another authentication host", async () => {
  api.startLocalLogin.mockRejectedValueOnce(new Error("Another sign-in is still open."));
  flushSync(() => root.render(<Harness />));
  await vi.waitFor(() => expect(host.textContent).toContain("Another sign-in"));
  flushSync(() => Array.from(host.querySelectorAll('button')).find(b => b.textContent?.trim() === 'Retry sign in')!.click());
  await vi.waitFor(() => expect(host.textContent).toContain("ABCD-12345"));
  expect(api.startLocalLogin).toHaveBeenLastCalledWith("company", expect.objectContaining({ restart: true }));
});

it("submits a Claude browser code through the owned local attempt", async () => {
  api.checkLocalLogin.mockResolvedValue({ status: "sign_in_required", authorizationUrl: "https://claude.ai/oauth/authorize?client_id=test" });
  flushSync(() => root.render(<Harness provider="anthropic" />));
  await vi.waitFor(() => expect(host.querySelector('input[aria-label="Authorization code"]')).not.toBeNull());
  const input = host.querySelector('input[aria-label="Authorization code"]') as HTMLInputElement;
  flushSync(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "fixture-code");
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  flushSync(() => Array.from(host.querySelectorAll("button")).find((button) => button.textContent === "Submit code")?.click());
  await vi.waitFor(() => expect(api.submitLocalLoginCode).toHaveBeenCalledWith("company", "attempt-1", "fixture-code"));
  await vi.waitFor(() => expect(host.textContent).toContain("Finishing sign-in"));
  expect(host.querySelector('input[aria-label="Authorization code"]')).toBeNull();
  expect(host.textContent).not.toContain("claude auth login");
});

it("submits a pasted Claude code once and waits for verification without another click", async () => {
  let finishSubmit!: () => void;
  api.submitLocalLoginCode.mockReturnValue(new Promise<void>(resolve => { finishSubmit = resolve; }));
  api.checkLocalLogin.mockResolvedValue({ status: "sign_in_required", authorizationUrl: "https://claude.ai/oauth/authorize?client_id=test" });
  flushSync(() => root.render(<Harness provider="anthropic" />));
  await vi.waitFor(() => expect(host.querySelector('input[aria-label="Authorization code"]')).not.toBeNull());
  const input = host.querySelector('input[aria-label="Authorization code"]') as HTMLInputElement;
  flushSync(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "old-code");
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  expect(api.submitLocalLoginCode).not.toHaveBeenCalled();
  input.select();
  const paste = () => {
    const event = new Event("paste", { bubbles: true, cancelable: true });
    Object.defineProperty(event, "clipboardData", { value: { getData: () => "  pasted-code#state\n" } });
    input.dispatchEvent(event);
  };
  flushSync(() => { paste(); paste(); });
  await vi.waitFor(() => expect(api.submitLocalLoginCode).toHaveBeenCalledWith("company", "attempt-1", "pasted-code#state"));
  expect(api.submitLocalLoginCode).toHaveBeenCalledTimes(1);
  expect(host.textContent).toContain("Finishing sign-in");
  expect(host.querySelector('input[aria-label="Authorization code"]')).toBeNull();
  expect(api.connectLocal).not.toHaveBeenCalled();
  finishSubmit();
  api.checkLocalLogin.mockResolvedValue({ status: "ready" });
  window.dispatchEvent(new Event("focus"));
  await vi.waitFor(() => expect(host.textContent).toContain("is signed in"));
});

it("hides a failed device prompt and lets the user restart sign-in", async () => {
  api.checkLocalLogin.mockResolvedValue({ status: "sign_in_required", authorizationUrl: "https://auth.openai.com/codex/device", code: "OLD-CODE", error: "Sign-in ended. Start sign-in again." });
  flushSync(() => root.render(<Harness />));
  await vi.waitFor(() => expect(host.querySelector('[role="alert"]')?.textContent).toContain("Sign-in ended"));
  expect(host.textContent).not.toContain("OLD-CODE");
  expect(host.querySelector('a[href="https://auth.openai.com/codex/device"]')).toBeNull();
  api.checkLocalLogin.mockResolvedValue({ status: "sign_in_required", authorizationUrl: "https://auth.openai.com/codex/device", code: "NEW-CODE" });
  flushSync(() => Array.from(host.querySelectorAll("button")).find(b => b.textContent?.trim() === "Retry sign in")!.click());
  await vi.waitFor(() => expect(host.textContent).toContain("NEW-CODE"));
  expect(host.querySelector('[role="alert"]')).toBeNull();
});

it.each(["start", "check"])("cancels a local subscription with a pending %s and ignores its late result", async stage => {
  let finish!: (result: unknown) => void;
  const pending = new Promise(resolve => { finish = resolve; });
  const held = stage === "start" ? api.startLocalLogin : api.checkLocalLogin;
  held.mockReturnValueOnce(pending);
  flushSync(() => root.render(<Harness />));
  await vi.waitFor(() => expect(held).toHaveBeenCalledTimes(1));
  flushSync(() => Array.from(host.querySelectorAll("button")).find(button => button.textContent === "Back")!.click());
  finish(stage === "start" ? { sessionId: "attempt-1", expiresAt: "2099-01-01T00:00:00Z" }
    : { status: "sign_in_required", authorizationUrl: "https://auth.openai.com/codex/device", code: "CANCELLED-CODE" });
  await vi.waitFor(() => expect(api.cancelLocalLogin).toHaveBeenCalledWith("company", "attempt-1"));
  window.dispatchEvent(new Event("focus"));
  await new Promise(resolve => setTimeout(resolve, 10));
  expect(host.textContent).not.toContain("CANCELLED-CODE");
  expect(api.checkLocalLogin).toHaveBeenCalledTimes(stage === "start" ? 0 : 1);
  expect(api.connectLocal).not.toHaveBeenCalled();
});

it("immediately triggers check after submitting a hosted Google redirect URL", async () => {
  api.checkLocalLogin
    .mockResolvedValueOnce({ status: "sign_in_required", authorizationUrl: "https://accounts.google.com/o/oauth2/v2/auth?state=hosted" })
    .mockResolvedValueOnce({ status: "ready", accountLabel: "hosted.user@example.test" });
  flushSync(() => root.render(<Harness provider="google" hostedRedirect />));
  await vi.waitFor(() => expect(host.querySelector('input[aria-label="Antigravity authorization code or callback URL"]')).not.toBeNull());
  expect(api.checkLocalLogin).toHaveBeenCalledTimes(1);

  const input = host.querySelector('input[aria-label="Antigravity authorization code or callback URL"]') as HTMLInputElement;
  flushSync(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "http://127.0.0.1:41234/?state=hosted&code=abc123");
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  flushSync(() => Array.from(host.querySelectorAll("button")).find(b => b.textContent === "Submit")!.click());

  await vi.waitFor(() => expect(api.submitLocalLoginCode).toHaveBeenCalledWith("company", "attempt-1", "http://127.0.0.1:41234/?state=hosted&code=abc123"));
  await vi.waitFor(() => expect(api.checkLocalLogin).toHaveBeenCalledTimes(2));
  await vi.waitFor(() => expect(host.textContent).toContain("hosted.user@example.test is signed in"));
});

it("connects with an existing local login when canUseExistingLogin is true", async () => {
  api.checkLocalLogin.mockResolvedValueOnce({
    status: "sign_in_required",
    canUseExistingLogin: true,
    error: "Browser sign-in unavailable",
  });
  api.useExistingLocalLogin.mockResolvedValueOnce({ connectionId: "conn-existing", grantId: "grant-existing" });
  flushSync(() => root.render(<Harness provider="anthropic" />));
  await vi.waitFor(() =>
    expect(Array.from(host.querySelectorAll("button")).find((b) => b.textContent === "Use existing login")).not.toBeUndefined(),
  );
  flushSync(() => Array.from(host.querySelectorAll("button")).find((b) => b.textContent === "Use existing login")!.click());
  await vi.waitFor(() => expect(api.useExistingLocalLogin).toHaveBeenCalledTimes(1));
  await vi.waitFor(() => expect(api.cancelLocalLogin).toHaveBeenCalledWith("company", "attempt-1"));
  await vi.waitFor(() => expect(host.textContent).toContain("Existing Claude Code login is signed in"));
});
