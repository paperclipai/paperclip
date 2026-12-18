// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { MARKDOWN_REVIEW_DOCUMENT_MAX_BYTES } from "@paperclipai/shared";
import { ApiUnavailableError } from "@/api/response";
import { ApiError, apiErrorFromResponse } from "@/api/client";
import { ANALYTICS_WORK_CONTENT_CLASS } from "@/lib/analytics/privacy";
import { ThemeProvider } from "@/context/ThemeContext";
import { TaskAttachmentAuthoring } from "./TaskAttachmentAuthoring";

const calls = vi.hoisted(() => ({ list: vi.fn(), session: vi.fn(), read: vi.fn(), save: vi.fn(), openDocument: vi.fn() }));
vi.mock("@/hooks/useDraftOwner", () => ({ useDraftOwner: () => "fixture-owner" }));
vi.mock("@/lib/account-scope", () => ({ bindAccount: () => ({ isCurrentAccount: () => true }) }));
vi.mock("@/api/auth", () => ({ authApi: { getSession: calls.session } }));
vi.mock("@/api/access", () => ({ accessApi: { getCurrentBoardAccess: async () => ({ isInstanceAdmin: true }) } }));
vi.mock("@/api/issues", () => ({ issuesApi: { listAttachments: calls.list, getDocument: calls.read, createAttachmentDocument: calls.save } }));
vi.mock("@/components/MarkdownEditor", () => ({
  MarkdownEditor: ({ value, onChange }: { value: string; onChange: (body: string) => void }) =>
    <textarea aria-label="Attachment body" value={value} onChange={event => onChange(event.target.value)} />,
}));
const attachmentId = "00000000-0000-4000-8000-000000000001";
const otherId = "00000000-0000-4000-8000-000000000004";
const document = {
  id: "00000000-0000-4000-8000-000000000002",
  latestRevisionId: "00000000-0000-4000-8000-000000000003",
  companyId: "company", issueId: "issue", key: `attachment-${attachmentId}`,
  sourceAttachmentId: attachmentId, format: "markdown", latestRevisionNumber: 1, body: "Saved fixture text",
};
const storageKey = `paperclip:attachment-draft:v1:${JSON.stringify(["fixture-owner", "company", "issue", attachmentId])}`;

type Click = (text: string) => Promise<void>;
type Show = (issueId: string, id: string) => Promise<void>;

async function withPanel(run: (host: HTMLElement, click: Click, show: Show) => Promise<void>, text = "Submitted body") {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  calls.session.mockResolvedValue({ user: { id: "fixture-owner" } });
  calls.list.mockResolvedValue([attachmentId, otherId].map(id => ({
    id, originalFilename: "Fixture.md", contentType: "text/markdown", byteSize: 100, contentPath: "/unused",
  })));
  vi.stubGlobal("fetch", vi.fn(async () => new Response(text)));
  const host = window.document.createElement("div");
  window.document.body.append(host);
  const root = createRoot(host);
  const client = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity } } });
  const click = (text: string) => act(async () => {
    const button = Array.from(host.querySelectorAll("button")).find((item) => item.textContent === text);
    expect(button).toBeTruthy();
    button!.click();
  });
  const show: Show = async (issueId, id) => {
    await act(async () => root.render(<QueryClientProvider client={client}><ThemeProvider>
      <TaskAttachmentAuthoring companyId="company" issueId={issueId} attachmentId={id} onOpenDocument={calls.openDocument} />
    </ThemeProvider></QueryClientProvider>));
    await vi.waitFor(async () => {
      await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });
      expect(host.querySelector("h2, [role=alert], textarea")).toBeTruthy();
    });
  };
  try {
    await run(host, click, show);
  } finally { await act(async () => root.unmount()); host.remove(); client.clear(); }
}

async function withDraft(run: (host: HTMLElement, click: Click) => Promise<void>) {
  calls.read.mockRejectedValueOnce(new ApiError("Missing", 404, null));
  await withPanel(async (host, click, show) => {
    await show("issue", attachmentId);
    await click("Continue editing");
    await run(host, click);
  });
}

afterEach(() => { localStorage.clear(); sessionStorage.clear(); vi.resetAllMocks(); vi.unstubAllGlobals(); });

it("marks the saved comparison as replay work content", async () => {
  calls.save.mockRejectedValueOnce(new ApiError("Conflict", 409, null));
  calls.read.mockResolvedValue(document);
  await withDraft(async (host, click) => {
    await click("Save as task document");
    expect(host.textContent).toContain("The draft was kept. Conflict");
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

it.each([
  [415, "Attachment is not Markdown"],
  [413, "Attachment or draft exceeds the Markdown size limit"],
] as const)("shows the rejection reason for %i and keeps the draft for retry", async (status, reason) => {
  const body = status === 413 ? "x".repeat(MARKDOWN_REVIEW_DOCUMENT_MAX_BYTES + 1) : "Edited body";
  calls.save.mockRejectedValueOnce(apiErrorFromResponse(new Response(null, { status }), { error: reason }))
    .mockResolvedValueOnce(document);
  await withDraft(async (host, click) => {
    await typeAttachment(host, body);
    await click("Save as task document");
    expect(host.querySelector('[role="status"]')?.textContent).toBe(`The draft was kept. ${reason}`);
    expect(host.querySelector("textarea")?.value).toBe(body);
    expect(JSON.parse(localStorage.getItem(storageKey)!)).toMatchObject({ body });
    expect(calls.openDocument).not.toHaveBeenCalled();
    expect(calls.read).toHaveBeenCalledOnce();

    await typeAttachment(host, "Short draft");
    await click("Save as task document");
    expect(calls.save).toHaveBeenLastCalledWith("issue", document.key, expect.objectContaining({ body: "Short draft" }));
    expect(calls.openDocument).toHaveBeenCalledWith(document);
    expect(host.querySelector('[role="status"]')).toBeNull();
    expect(localStorage.getItem(storageKey)).toBeNull();
  });
});

it.each([new TypeError("Failed to fetch"), new ApiUnavailableError(201)])(
  "keeps the draft and checks for a saved copy after $name",
  async (failure) => {
    calls.save.mockRejectedValueOnce(failure);
    calls.read.mockResolvedValue(document);
    await withDraft(async (host, click) => {
      await click("Save as task document");
      expect(host.querySelector('[role="status"]')?.textContent).toBe("Could not confirm the save. The draft was kept.");
      expect(host.querySelector("textarea")?.value).toBe("Submitted body");
      expect(host.querySelector("pre")?.textContent).toBe(document.body);
      expect(calls.openDocument).not.toHaveBeenCalled();
    });
  },
);

it("keeps the draft when the creation receipt does not match the attachment", async () => {
  calls.save.mockResolvedValueOnce({ ...document, sourceAttachmentId: null });
  await withDraft(async (host, click) => {
    await click("Save as task document");
    expect(host.textContent).toContain("Could not confirm the save.");
    expect(localStorage.getItem(storageKey)).not.toBeNull();
    expect(calls.openDocument).not.toHaveBeenCalled();
  });
});

it("keeps the permission message for a denied save", async () => {
  calls.save.mockRejectedValueOnce(new ApiError("Forbidden", 403, null));
  await withDraft(async (host, click) => {
    await click("Save as task document");
    expect(host.textContent).toContain("You do not have permission to save this attachment.");
    expect(localStorage.getItem(storageKey)).not.toBeNull();
    expect(calls.read).toHaveBeenCalledOnce();
  });
});

it.each(["---\ntitle: Notes\n---", "![image](https://example.org/a)", "[notes][ref]", "[ref]: https://example.org",
  "<span>hello</span>", "[local](notes.md)", "[mail](mailto:test@example.org)", "  "])(
  "previews without an edit action for %s", async text => {
    await withPanel(async (host, _click, show) => {
      await show("issue", attachmentId);
      expect(host.querySelector("h2")?.textContent).toBe("Fixture.md");
      expect(host.textContent).not.toContain("Continue editing");
    }, text);
  },
);

it("rechecks the session on a fresh read and hides a cached preview if verification fails", async () => {
  await withPanel(async (host, click, show) => {
    await show("issue", attachmentId);
    expect(host.textContent).toContain("Continue editing");
    expect(fetch).toHaveBeenCalledWith(`/api/attachments/${attachmentId}/content`,
      expect.objectContaining({ cache: "no-store", credentials: "same-origin" }));
    await show("issue", otherId);
    calls.session.mockResolvedValueOnce({ user: { id: "different" } });
    await show("issue", attachmentId);
    expect(fetch).toHaveBeenCalledTimes(3);
    expect(host.querySelector("[role=alert]")?.textContent).toContain("Could not preview");
    expect(host.textContent).not.toContain("Continue editing");
    vi.mocked(fetch).mockResolvedValueOnce(new Response("Fresh text"));
    await click("Retry");
    await vi.waitFor(async () => {
      await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });
      expect(host.textContent).toContain("Continue editing");
    });
    calls.read.mockRejectedValueOnce(new ApiError("Missing", 404, null));
    await click("Continue editing");
    expect(host.querySelector("textarea")?.value).toBe("Fresh text");
    expect(calls.read).toHaveBeenCalledWith("issue", document.key, { fresh: true, cache: "no-store" });
  }, "[public](https://example.org)");
});

it("keeps draft bodies separate across both task and attachment changes", async () => {
  calls.read.mockRejectedValue(new ApiError("Missing", 404, null));
  await withPanel(async (host, click, show) => {
    for (const [issue, id, value] of [
      ["issue", attachmentId, "First draft"], ["issue", otherId, "Second draft"], ["another", otherId, "Third draft"],
    ] as const) {
      await show(issue, id);
      expect(host.querySelector("textarea")).toBeNull();
      await click("Continue editing");
      expect(host.querySelector("textarea")?.value).toBe("Submitted body");
      await typeAttachment(host, value);
    }
    await show("issue", otherId);
    await click("Continue editing");
    expect(host.querySelector("textarea")?.value).toBe("Second draft");
    await show("issue", attachmentId);
    await click("Continue editing");
    expect(host.querySelector("textarea")?.value).toBe("First draft");
  });
});
