// @vitest-environment jsdom

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PaperclipVersionSection } from "./PaperclipVersionSection";

const mocks = vi.hoisted(() => ({
  getHealth: vi.fn(),
  copyText: vi.fn(),
}));

vi.mock("@/api/health", () => ({ healthApi: { get: mocks.getHealth } }));
vi.mock("@/lib/clipboard", () => ({ copyTextToClipboard: mocks.copyText }));

const latestStable = "2026.510.0";
const olderRelease = "2026.509.0";
const fetchRegistry = vi.fn();

let client: QueryClient;
let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.resetAllMocks();
  vi.stubGlobal("fetch", fetchRegistry);
  fetchRegistry.mockImplementation(async () => Response.json({ version: latestStable }));
  client = new QueryClient();
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(() => {
  flushSync(() => root.unmount());
  client.clear();
  container.remove();
  vi.unstubAllGlobals();
});

async function renderVersion(runningVersion: string | undefined = olderRelease) {
  mocks.getHealth.mockResolvedValue({ status: "ok", version: runningVersion });
  flushSync(() => {
    root.render(
      <QueryClientProvider client={client}>
        <PaperclipVersionSection />
      </QueryClientProvider>,
    );
  });
  await vi.waitFor(() => expect(container.querySelector("dd")?.textContent).toBe(runningVersion ?? "Unavailable"));
}

function button(label: string, scope: ParentNode = container) {
  return [...scope.querySelectorAll("button")].find((entry) => entry.textContent === label);
}

function checkForUpdates() {
  button("Check for updates")!.click();
}

function result() {
  return container.querySelector('[role="status"]')?.textContent;
}

async function openUpdateDialog() {
  checkForUpdates();
  await vi.waitFor(() => expect(button("Update")).toBeDefined());
  button("Update")!.click();
  return vi.waitFor(() => {
    const dialog = document.querySelector<HTMLElement>('[role="dialog"]');
    expect(dialog).not.toBeNull();
    return dialog!;
  });
}

describe("Paperclip version settings", () => {
  it.each([
    [latestStable, "Up to date"],
    [olderRelease, "Update available"],
    [`${latestStable}-canary.1`, "Update available"],
    ["2026.511.0", "Ahead of stable"],
    ["0.3.1", "Comparison unavailable"],
  ])("compares server version %s with stable", async (runningVersion, expected) => {
    await renderVersion(runningVersion);
    expect(fetchRegistry).not.toHaveBeenCalled();
    expect(result()).toBe("");

    checkForUpdates();
    await vi.waitFor(() => expect(result()).toBe(expected));
    expect(fetchRegistry).toHaveBeenCalledTimes(1);
    expect(Boolean(button("Update"))).toBe(expected === "Update available");
  });

  it("can retry when the registry request fails", async () => {
    fetchRegistry.mockResolvedValueOnce(new Response(null, { status: 503 }));
    await renderVersion();

    checkForUpdates();
    await vi.waitFor(() => expect(result()).toContain("Couldn’t check for updates"));
    expect(button("Update")).toBeUndefined();

    checkForUpdates();
    await vi.waitFor(() => expect(result()).toBe("Update available"));
  });

  it("shows an update action for each installation method", async () => {
    await renderVersion();
    const dialog = await openUpdateDialog();
    const select = dialog.querySelector("select")!;
    const methods = [
      ["managed", "paperclipai update --latest", null],
      ["managed-git", "paperclipai update", null],
      ["npm", "npm install --global paperclipai@latest", null],
      ["npx", "npx paperclipai@latest run", null],
      ["container", null, "https://docs.paperclip.ing/reference/deploy/docker/"],
      ["source", null, "https://docs.paperclip.ing/how-to/update-paperclip/"],
    ] as const;

    expect([...select.options].map((option) => option.value)).toEqual(methods.map(([method]) => method));
    for (const [method, command, guide] of methods) {
      select.value = method;
      select.dispatchEvent(new Event("change", { bubbles: true }));
      await vi.waitFor(() => {
        expect(dialog.querySelector("code")?.textContent ?? null).toBe(command);
        expect(dialog.querySelector("a")?.getAttribute("href") ?? null).toBe(guide);
      });
      if (method === "managed" || method === "managed-git") {
        expect(dialog.textContent).toContain("stop it after updating and start it again with paperclipai run");
      }
      if (method === "npx") {
        expect(dialog.textContent).toContain("append your original options");
        for (const option of ["--instance", "--config", "--data-dir"]) {
          expect(dialog.textContent).toContain(option);
        }
      }
      if (method === "managed-git") {
        expect(dialog.textContent).toContain("keeps the same ref");
      }
    }
  });

  it("reports clipboard failure and can copy on retry", async () => {
    mocks.copyText.mockRejectedValueOnce(new Error("Clipboard unavailable")).mockResolvedValueOnce(undefined);
    await renderVersion();
    const dialog = await openUpdateDialog();

    button("Copy command", dialog)!.click();
    await vi.waitFor(() => expect(dialog.querySelector('[role="status"]')?.textContent).toContain("Couldn’t copy"));

    button("Copy command", dialog)!.click();
    await vi.waitFor(() => expect(button("Copied", dialog)).toBeDefined());
    expect(mocks.copyText.mock.calls.map(([command]) => command)).toEqual([
      "paperclipai update --latest",
      "paperclipai update --latest",
    ]);
  });
});
