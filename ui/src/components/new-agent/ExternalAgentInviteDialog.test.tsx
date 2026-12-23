// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { queryKeys } from "@/lib/queryKeys";
import { ExternalAgentInviteDialog } from "./ExternalAgentInviteDialog";
import { ExternalAgentInviteContent, MuseConnectionChecks } from "./ExternalAgentInviteContent";
import { Dialog } from "../ui/dialog";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

const mocks = vi.hoisted(() => ({
  getExperimental: vi.fn(),
}));

vi.mock("@/context/CompanyContext", () => ({
  useCompany: () => ({ selectedCompany: { id: "company-1", name: "Acme" } }),
}));

vi.mock("@/api/instanceSettings", () => ({
  instanceSettingsApi: {
    getExperimental: mocks.getExperimental,
  },
}));

vi.mock("@/api/dotInvitations", () => ({
  dotInvitationsApi: {
    create: vi.fn(),
    connection: vi.fn(),
    pair: vi.fn(),
    retry: vi.fn(),
  },
}));

vi.mock("@/api/museInvitations", () => ({
  museInvitationsApi: {
    resume: vi.fn(),
    create: vi.fn(),
  },
}));

vi.mock("@/api/access", () => ({
  accessApi: {
    createCompanyInvite: vi.fn(),
    getInviteOnboarding: vi.fn(),
  },
}));

vi.mock("@/api/companies-query", () => ({
  useAccountIdentity: () => ({ userId: "user-1", settled: true, failed: false }),
}));

vi.mock("@/lib/router", () => ({
  Link: ({ to, children, ...props }: { to: string; children: React.ReactNode }) => (
    <a href={to} {...props}>{children}</a>
  ),
}));

async function flushReact() {
  for (let index = 0; index < 5; index += 1) {
    await Promise.resolve();
    await new Promise((resolve) => window.setTimeout(resolve, 0));
  }
  flushSync(() => {});
}

describe("ExternalAgentInviteDialog hiddenSettings copy", () => {
  let host: HTMLDivElement;
  let root: Root | null = null;

  beforeEach(() => {
    vi.clearAllMocks();
    host = document.createElement("div");
    document.body.appendChild(host);
  });

  afterEach(() => {
    flushSync(() => root?.unmount());
    root = null;
    host.remove();
  });

  async function renderDialog({
    experimental,
    hiddenSettings,
    initialPreset = null,
  }: {
    experimental: Record<string, unknown>;
    hiddenSettings?: string[];
    initialPreset?: "dot" | "grok_bot" | "muse" | "hermes" | "other" | null;
  }) {
    mocks.getExperimental.mockResolvedValue(experimental);
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    if (hiddenSettings !== undefined) {
      client.setQueryData(queryKeys.health, { status: "ok", hiddenSettings });
    }
    root = createRoot(host);
    flushSync(() => {
      root!.render(
        <QueryClientProvider client={client}>
          <ExternalAgentInviteDialog
            companyId="company-1"
            initialPreset={initialPreset}
            onClose={vi.fn()}
            onBack={vi.fn()}
          />
        </QueryClientProvider>,
      );
    });
    await flushReact();
  }

  it("shows operator-managed copy for OpenAI Dot when instance.experimental.enableOpenAiDot is hidden", async () => {
    await renderDialog({
      experimental: {
        enableOpenAiDot: false,
        enableGrokBot: true,
        enableNativeRunner: true,
      },
      hiddenSettings: ["instance.experimental.enableOpenAiDot"],
    });

    const text = document.body.textContent ?? "";
    expect(text).toContain("OpenAI Dot is managed by your hosting operator. Contact support to request access.");
    expect(text).not.toContain("Enable OpenAI Dot in experimental settings");

    const dotButton = Array.from(document.body.querySelectorAll("button")).find((button) =>
      button.textContent?.includes("Dot"),
    );
    expect(dotButton?.disabled).toBe(true);
    expect(dotButton?.getAttribute("title")).toBe(
      "OpenAI Dot is managed by your hosting operator. Contact support to request access.",
    );
  });

  it("shows operator-managed copy for both Dot and Grok Bot when the experimental page is hidden", async () => {
    await renderDialog({
      experimental: {
        enableOpenAiDot: false,
        enableGrokBot: false,
        enableNativeRunner: false,
      },
      hiddenSettings: ["instance.experimental"],
    });

    const text = document.body.textContent ?? "";
    expect(text).toContain("OpenAI Dot is managed by your hosting operator. Contact support to request access.");
    expect(text).toContain("Grok Bot is managed by your hosting operator. Contact support to request access.");
    expect(text).not.toMatch(/experimental settings/i);
  });

  it("keeps self-hosted experimental settings guidance when enableOpenAiDot is not hidden", async () => {
    await renderDialog({
      experimental: {
        enableOpenAiDot: false,
        enableGrokBot: false,
        enableNativeRunner: true,
      },
      hiddenSettings: [],
    });

    const text = document.body.textContent ?? "";
    expect(text).toContain("Enable OpenAI Dot in experimental settings.");
    expect(text).toContain("Enable Grok Bot in Settings → General.");
  });

  it("directs users to the operator when Grok Bot is centrally disabled", async () => {
    await renderDialog({
      experimental: { enableGrokBot: false, enableNativeRunner: true, managedKeys: { enableGrokBot: { managed: true } } },
      hiddenSettings: [],
    });
    expect(document.body.textContent).toContain("Grok Bot is managed by your hosting operator.");
  });

  it("shows operator-managed copy for Muse when instance.experimental.enableMuse is hidden", async () => {
    await renderDialog({
      experimental: {
        enableOpenAiDot: true,
        enableGrokBot: true,
        enableMuse: false,
        enableNativeRunner: true,
      },
      hiddenSettings: ["instance.experimental.enableMuse"],
      initialPreset: "muse",
    });

    const text = document.body.textContent ?? "";
    expect(text).toContain("Muse is managed by your hosting operator. Contact support to request access.");
    expect(text).not.toContain("Enable Muse and Paperclip Runner in experimental settings");
  });

  it("keeps self-hosted experimental settings guidance for Muse when toggles are not hidden", async () => {
    await renderDialog({
      experimental: {
        enableOpenAiDot: true,
        enableGrokBot: true,
        enableMuse: false,
        enableNativeRunner: true,
      },
      hiddenSettings: [],
      initialPreset: "muse",
    });

    const text = document.body.textContent ?? "";
    expect(text).toContain("Enable Muse and Paperclip Runner in experimental settings to connect your personal Muse.");
  });

  it.each([
    { label: "hidden", hiddenSettings: ["instance.experimental.enableNativeRunner"], managedKeys: {} },
    { label: "managed", hiddenSettings: [], managedKeys: { enableNativeRunner: { managed: true } } },
  ])("shows operator-managed copy for Grok Bot when Paperclip Runner is disabled and $label", async ({ hiddenSettings, managedKeys }) => {
    await renderDialog({
      experimental: {
        enableOpenAiDot: true,
        enableGrokBot: true,
        enableNativeRunner: false,
        managedKeys,
      },
      hiddenSettings,
    });

    const text = document.body.textContent ?? "";
    expect(text).toContain("Contact your hosting operator to enable Paperclip Runner.");
    expect(text).not.toContain("Grok Bot is managed by your hosting operator.");
    expect(text).not.toContain("Enable Paperclip Runner in Settings → Experimental.");
  });

  it("keeps self-hosted experimental settings guidance for Grok Bot when only enableNativeRunner is disabled and visible", async () => {
    await renderDialog({
      experimental: {
        enableOpenAiDot: true,
        enableGrokBot: true,
        enableNativeRunner: false,
      },
      hiddenSettings: [],
    });

    const text = document.body.textContent ?? "";
    expect(text).toContain("Enable Paperclip Runner in Settings → Experimental.");
    expect(text).not.toContain("Grok Bot is managed by your hosting operator.");
  });

  it("shows operator-managed copy for Muse when only enableNativeRunner is disabled and hidden", async () => {
    await renderDialog({
      experimental: {
        enableOpenAiDot: true,
        enableGrokBot: true,
        enableMuse: true,
        enableNativeRunner: false,
      },
      hiddenSettings: ["instance.experimental.enableNativeRunner"],
      initialPreset: "muse",
    });

    const text = document.body.textContent ?? "";
    expect(text).toContain("Muse is managed by your hosting operator. Contact support to request access.");
    expect(text).not.toContain("Enable Muse and Paperclip Runner in experimental settings");
  });

  it("keeps self-hosted experimental settings guidance for Muse when only enableNativeRunner is disabled and visible", async () => {
    await renderDialog({
      experimental: {
        enableOpenAiDot: true,
        enableGrokBot: true,
        enableMuse: true,
        enableNativeRunner: false,
      },
      hiddenSettings: [],
      initialPreset: "muse",
    });

    const text = document.body.textContent ?? "";
    expect(text).toContain("Enable Muse and Paperclip Runner in experimental settings to connect your personal Muse.");
    expect(text).not.toContain("Muse is managed by your hosting operator.");
  });

  it("distinguishes successful Muse connection checks from acceptance of an assignment", () => {
    root = createRoot(host);
    flushSync(() => root!.render(<MuseConnectionChecks state={{
      paired: true, receiverDetected: true, backgroundReplyVerified: true, ready: true,
    }} />));
    expect(host.querySelector('[role="status"]')?.textContent).toBe(
      "Muse is connected. Check each task to see whether Muse has accepted it.",
    );
    expect(host.textContent).not.toContain("confirms Muse can work");
  });

  it("names the resumed Muse agent and company while showing disconnected checks", async () => {
    const client = new QueryClient();
    root = createRoot(host);
    flushSync(() => root!.render(<QueryClientProvider client={client}><Dialog open onOpenChange={vi.fn()}>
      <ExternalAgentInviteContent preset="muse" prompt="fresh prompt" companyName="Acme"
        museAgentName="Maia" museConnection={{ paired: true, receiverDetected: true,
          backgroundReplyVerified: true, ready: false, problem: "disconnected" }}
        connection={{ phase: "waiting" }} onSelect={vi.fn()} onBack={vi.fn()} onClose={vi.fn()}
        onCopied={vi.fn()} onRetry={vi.fn()} onNewPrompt={vi.fn()} />
    </Dialog>
    </QueryClientProvider>));

    expect(document.body.textContent).toContain("Reconnect Maia in Acme to your personal Muse. This keeps the same Paperclip agent.");
    expect(Array.from(document.body.querySelectorAll("button")).some(button => button.textContent === "Reconnect Muse")).toBe(true);
  });
});
