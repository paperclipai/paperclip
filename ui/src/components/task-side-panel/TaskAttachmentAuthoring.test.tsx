// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { ApiError } from "@/api/client";
import { ANALYTICS_WORK_CONTENT_CLASS } from "@/lib/analytics/privacy";
import { TaskAttachmentAuthoring } from "./TaskAttachmentAuthoring";

const calls = vi.hoisted(() => ({ read: vi.fn(), save: vi.fn(), openDocument: vi.fn() }));
vi.mock("@/hooks/useDraftOwner", () => ({ useDraftOwner: () => "fixture-owner" }));
vi.mock("@/lib/account-scope", () => ({ bindAccount: () => ({ isCurrentAccount: () => true }) }));
vi.mock("@/api/auth", () => ({ authApi: { getSession: async () => ({ user: { id: "fixture-owner" } }) } }));
vi.mock("@/api/access", () => ({ accessApi: { getCurrentBoardAccess: async () => ({ isInstanceAdmin: true }) } }));
vi.mock("@/api/issues", () => ({ issuesApi: { getAttachmentDocument: calls.read, createAttachmentDocument: calls.save } }));
vi.mock("@/components/MarkdownEditor", () => ({
  MarkdownEditor: ({ value, onChange }: { value: string; onChange: (body: string) => void }) =>
    <textarea aria-label="Attachment body" value={value} onChange={event => onChange(event.target.value)} />,
}));
vi.mock("./TaskAttachmentPanel", () => ({
  TaskAttachmentPanel: ({ authoring }: { authoring: { draft: ReactNode; open: (title: string, body: string) => void } }) =>
    authoring.draft ?? <button onClick={() => authoring.open("Fixture", "Submitted body")}>Continue editing</button>,
}));

const attachmentId = "00000000-0000-4000-8000-000000000001";
const document = {
  id: "00000000-0000-4000-8000-000000000002",
  latestRevisionId: "00000000-0000-4000-8000-000000000003",
  companyId: "company", issueId: "issue", key: `attachment-${attachmentId}`,
  sourceAttachmentId: attachmentId, format: "markdown", latestRevisionNumber: 1, body: "Saved fixture text",
};
const storageKey = `paperclip:attachment-draft:v1:${JSON.stringify(["fixture-owner", "company", "issue", attachmentId])}`;

async function withDraft(run: (host: HTMLElement, click: (text: string) => Promise<void>) => Promise<void>) {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  calls.read.mockRejectedValueOnce(new ApiError("Missing", 404, null));
  const host = window.document.createElement("div");
  window.document.body.append(host);
  const root = createRoot(host);
  const client = new QueryClient();
  const click = (text: string) => act(async () => {
    const button = Array.from(host.querySelectorAll("button")).find((item) => item.textContent === text);
    expect(button).toBeTruthy();
    button!.click();
  });
  try {
    await act(async () => root.render(<QueryClientProvider client={client}>
      <TaskAttachmentAuthoring companyId="company" issueId="issue" attachmentId={attachmentId} onOpenDocument={calls.openDocument} />
    </QueryClientProvider>));
    await click("Continue editing");
    await run(host, click);
  } finally { await act(async () => root.unmount()); host.remove(); client.clear(); }
}

afterEach(() => { localStorage.clear(); sessionStorage.clear(); vi.resetAllMocks(); vi.unstubAllGlobals(); });

it("marks the saved comparison as replay work content", async () => {
  calls.save.mockRejectedValueOnce(new ApiError("Conflict", 409, null));
  calls.read.mockResolvedValue(document);
  await withDraft(async (host, click) => {
    await click("Save as task document");
    expect(host.querySelector("pre")?.textContent).toBe(document.body);
    expect(host.querySelector("pre")?.closest(`.${ANALYTICS_WORK_CONTENT_CLASS}`)).not.toBeNull();
  });
});

it("keeps the other tab's later backup when creation succeeds", async () => {
  let resolve!: (value: typeof document) => void;
  calls.save.mockReturnValueOnce(new Promise<typeof document>((done) => { resolve = done; }));
  await withDraft(async (_host, click) => {
    await click("Save as task document");
    expect(calls.save).toHaveBeenCalledOnce();
    const newer = { title: "Fixture", body: "Newer draft from B", backupId: "tab-b-edit" };
    localStorage.setItem(storageKey, JSON.stringify(newer));
    await act(async () => resolve(document));
    expect(calls.openDocument).toHaveBeenCalledOnce();
    expect(JSON.parse(localStorage.getItem(storageKey)!)).toEqual(newer);
  });
});

it("clears the submitted backup once its own creation succeeds", async () => {
  calls.save.mockResolvedValueOnce(document);
  await withDraft(async (_host, click) => {
    await click("Save as task document");
    expect(calls.openDocument).toHaveBeenCalledOnce();
    expect(localStorage.getItem(storageKey)).toBeNull();
  });
});

it("places return before save on opposite sides of the form footer", async () => {
  await withDraft(async (host) => {
    const buttons = Array.from(host.querySelectorAll("button"));
    expect(buttons.map((button) => button.textContent)).toEqual(["Return to preview", "Save as task document"]);
    const footer = buttons[0]!.parentElement!;
    expect(footer).toBe(buttons[1]!.parentElement);
    expect(footer.classList).toContain("justify-between");
    expect(footer.classList).toContain("w-full");
  });
});

async function typeAttachment(host: HTMLElement, value: string) {
  await act(async () => {
    const input = host.querySelector("textarea")!;
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

it("opens and persists a draft when randomUUID is unavailable", async () => {
  vi.stubGlobal("crypto", { getRandomValues: (bytes: Uint8Array) => bytes.fill(12) });
  await withDraft(async (host) => {
    expect(host.querySelector("textarea")?.value).toBe("Submitted body");
    await typeAttachment(host, "Edited on HTTP");
    expect(JSON.parse(localStorage.getItem(storageKey)!)).toMatchObject({ body: "Edited on HTTP" });
  });
});

it("reopens this tab's draft after returning to preview without replacing the other backup", async () => {
  await withDraft(async (host, click) => {
    await typeAttachment(host, "Tab A edit");
    const other = { title: "Fixture", body: "Tab B edit", backupId: "tab-b-edit" };
    localStorage.setItem(storageKey, JSON.stringify(other));
    await click("Return to preview");
    expect(host.querySelector("textarea")).toBeNull();
    calls.read.mockRejectedValueOnce(new ApiError("Missing", 404, null));
    await click("Continue editing");
    expect(host.querySelector("textarea")?.value).toBe("Tab A edit");
    expect(JSON.parse(localStorage.getItem(storageKey)!)).toEqual(other);
  });
});
