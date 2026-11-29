// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MarkdownBody } from "./MarkdownBody";
import { ThemeProvider } from "../context/ThemeContext";
import { queryKeys } from "../lib/queryKeys";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const company = { id: "company-1", issuePrefix: "DEMO" };
vi.mock("../context/CompanyContext", () => ({
  useCompany: () => ({ selectedCompany: company }),
  useOptionalCompany: () => ({ selectedCompanyId: company.id, companies: [company] }),
}));
const api = vi.hoisted(() => ({ get: vi.fn(), list: vi.fn() }));
vi.mock("../api/approvals", () => ({ approvalsApi: api }));
const id = "11111111-2222-4333-8444-555555555555";
const title = "Approve merge of example PR";
const approval = { id, companyId: company.id, type: "request_board_approval", status: "approved", createdAt: "2026-11-01T00:00:00Z", payload: { title, summary: "Review the rebased change before merge." } };
const clients: QueryClient[] = [];
afterEach(() => { clients.forEach((c) => c.clear()); clients.length = 0; vi.clearAllMocks(); });
function tree(markdown: string, seeded = true, value = approval, listed = [value], embedApprovals = false) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  clients.push(client);
  if (seeded) {
    client.setQueryData(queryKeys.approvals.detail(id), value);
    client.setQueryData(queryKeys.approvals.list(company.id), listed);
  }
  return <QueryClientProvider client={client}><MemoryRouter initialEntries={["/DEMO/issues/DEMO-1"]}>
    <ThemeProvider><MarkdownBody embedApprovals={embedApprovals}>{markdown}</MarkdownBody></ThemeProvider>
  </MemoryRouter></QueryClientProvider>;
}
function render(markdown: string) { return renderToStaticMarkup(tree(markdown)); }

describe("Markdown approval references", () => {
  it.each([`/approvals/${id}`, `${window.location.origin}/approvals/${id}`, `/DEMO/approvals/${id}`])(
    "uses a company-prefixed link and saved title for %s", (href) => {
      const html = render(`[${id}](${href})`);
      expect(html).toContain(`href="/DEMO/approvals/${id}"`);
      expect(html).toContain(`>${title}</a>`);
      expect(html).not.toContain('target="_blank"');
    });
  it.each([`approval ${id.slice(0, 8)}`, `Approval ${id}`, `Board approval ${id.slice(0, 8)}`])("shows the saved title for generic ID label %s", (label) => {
    const html = render(`[${label}](/DEMO/approvals/${id})`);
    expect(html).toContain(`>${title}</a>`);
    expect(html).not.toContain(`>${label}</a>`);
  });
  it("renders a standalone approval as an expanded card when descriptions opt in", () => {
    const html = renderToStaticMarkup(tree(`[approval ${id.slice(0, 8)}](/DEMO/approvals/${id})`, true, approval, [approval], true));
    expect(html).toContain('data-approval-embed');
    expect(html).toContain(title);
    expect(html).toContain("Review the rebased change before merge.");
    expect(html).toContain("approved");
    expect(html).toContain("View details");
    expect(html).not.toMatch(/<p[^>]*><div/);
    expect(html).not.toMatch(/<button[^>]*>Approve</);
  });
  it("keeps approval references inline within sentences even when embeds are enabled", () => {
    const html = renderToStaticMarkup(tree(`Waiting for [approval ${id.slice(0, 8)}](/approvals/${id}) before merge.`, true, approval, [approval], true));
    expect(html).not.toContain('data-approval-embed');
    expect(html).toContain(`>${title}</a>`);
    expect(html).toContain("before merge.");
  });
  it("does not embed another company's approval or external approval URL", () => {
    const other = { ...approval, companyId: "other-company" };
    const html = renderToStaticMarkup(tree(`[Other](/OTHER/approvals/${id})`, true, other, [other], true));
    expect(html).not.toContain('data-approval-embed');
    expect(html).not.toContain(title);
    const external = renderToStaticMarkup(tree(`[External](https://example.com/approvals/${id})`, true, approval, [approval], true));
    expect(external).not.toContain('data-approval-embed');
    expect(external).toContain('https://example.com');
  });
  it("does not recursively expand approval links inside an approval payload", () => {
    const recursive = { ...approval, payload: { title, summary: `[approval ${id.slice(0, 8)}](/approvals/${id})` } };
    const html = renderToStaticMarkup(tree(`[approval](/approvals/${id})`, true, recursive, [recursive], true));
    expect(html.match(/data-approval-embed=/g)).toHaveLength(1);
  });
  it("shows a failed embedded lookup and lets the reader retry", async () => {
    api.get.mockRejectedValue(new Error("temporarily unavailable"));
    const host = document.createElement("div");
    const root = createRoot(host);
    try {
      await act(async () => root.render(tree(`[Review decision](/approvals/${id})`, false, approval, [approval], true)));
      await vi.waitFor(async () => {
        await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
        expect(host.querySelector('[role="alert"]')?.textContent).toContain("could not be loaded");
      });
      api.get.mockResolvedValue(approval);
      await act(async () => host.querySelector("button")!.click());
      await vi.waitFor(async () => {
        await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
        expect(host.querySelector('[data-approval-embed]')?.textContent).toContain(title);
      });
    } finally { await act(async () => root.unmount()); }
  });
  it.each([false, true])("keeps Markdown usable outside app/query providers (embeds %s)", (embedApprovals) => {
    const html = renderToStaticMarkup(<ThemeProvider><MarkdownBody embedApprovals={embedApprovals}>{`[Review decision](/DEMO/approvals/${id})`}</MarkdownBody></ThemeProvider>);
    expect(html).toContain(`href="/DEMO/approvals/${id}"`);
    expect(html).toContain("Review decision");
    expect(html).not.toContain('data-approval-embed');
  });
  it("links the approval UUID in the reported summary", () => {
    const html = render(`Requested board approval ${id}; waiting for that decision before merge.`);
    expect(html).toContain(`href="/DEMO/approvals/${id}"`);
    expect(html).toContain(title);
    expect(html).toContain("; waiting for that decision before merge.");
  });
  it.each([
    `Board approval ${id.slice(0, 8)} pending for PR #87 merge.`,
    `**Board approval** \`${id.slice(0, 8)}\` pending for PR #87 merge.`,
    `**Board approval:** \`${id}\` pending.`,
  ])("resolves formatted approval references: %s", (markdown) => {
    const html = render(markdown);
    expect(html).toContain(`href="/DEMO/approvals/${id}"`);
    expect(html).toContain(`>${title}</a>`);
  });
  it("does not guess an ambiguous or unavailable short approval", () => {
    for (const listed of [[], [approval, { ...approval, id: id.slice(0, -1) + "6" }]]) {
      const html = renderToStaticMarkup(tree(`**Board approval** \`${id.slice(0, 8)}\` pending.`, true, approval, listed));
      expect(html).not.toContain('href="/DEMO/approvals/');
      expect(html).toContain(id.slice(0, 8));
    }
  });
  it("keeps short references isolated from other companies and prefixes", () => {
    const other = { ...approval, companyId: "other-company" };
    const html = renderToStaticMarkup(tree(`Board approval ${id.slice(0, 8)}.`, true, other));
    expect(html).not.toContain('href="/DEMO/approvals/');
    expect(html).not.toContain(title);
    expect(render(`[${id.slice(0, 8)}](/OTHER/approvals/${id.slice(0, 8)})`)).not.toContain(`/OTHER/approvals/${id}`);
  });
  it("resolves uppercase short links without dropping suffixes", () => {
    const short = id.slice(0, 8).toUpperCase();
    const html = render(`[${short}](/approvals/${short}?view=full#comments)`);
    expect(html).toContain(`href="/DEMO/approvals/${id}?view=full#comments"`);
    expect(html).toContain(title);
  });
  it("preserves unrelated short IDs and code samples", () => {
    const html = render(`Run \`${id.slice(0, 8)}\` and \`board approval ${id}\`.`);
    expect(html).not.toContain('href="/DEMO/approvals/');
  });
  it("resolves uncached short references from the company approval list", async () => {
    api.list.mockResolvedValue([approval]);
    const host = document.createElement("div");
    const root = createRoot(host);
    try {
      await act(async () => { root.render(tree(`**Board approval** \`${id.slice(0, 8)}\` pending.`, false)); });
      await vi.waitFor(async () => {
        await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
        expect(host.querySelector("a")?.getAttribute("href")).toBe(`/DEMO/approvals/${id}`);
        expect(host.textContent).toContain(title);
      });
    } finally { await act(async () => root.unmount()); }
  });
  it("preserves descriptive labels and query/fragment suffixes", () => {
    const html = render(`[Review this decision](/approvals/${id}?view=full#comments)`);
    expect(html).toContain(`href="/DEMO/approvals/${id}?view=full#comments"`);
    expect(html).toContain(">Review this decision</a>");
  });
  it("does not rewrite external approvals or unrelated UUIDs or code", () => {
    const html = render(`[External](https://example.com/approvals/${id})\n\nRun ${id}\n\n\`approval ${id}\`\n\n\`\`\`text\napproval ${id}\n\`\`\``);
    expect(html).toContain(`href="https://example.com/approvals/${id}"`);
    expect(html).not.toContain('href="/DEMO/approvals/');
    expect(html).toMatch(new RegExp(`<code[^>]*>approval ${id}</code>`));
  });
  it("preserves hosted company-ID URLs even when the approval ID exists locally", () => {
    const href = `https://app.paperclip.so/companies/${company.id}/approvals/${id}`;
    const html = render(`**Board approval:** ${href}`);
    expect(html).toContain(`href="${href}"`);
    expect(html).toContain('target="_blank"');
    expect(html).not.toContain(`href="/DEMO/approvals/${id}"`);
    expect(html).not.toContain(title);
  });
  it.each(["/PAP/approvals", "/PAP/APPROVALS", `${window.location.origin}/PAP/approvals`])("corrects a copied prefix after verifying ownership: %s", (path) => {
    const html = render(`[Review this decision](${path}/${id}?view=full#comments)`);
    expect(html).toContain(`href="/DEMO/approvals/${id}?view=full#comments"`);
    expect(html).toContain(">Review this decision</a>");
    expect(html).toContain(`title="${title}"`);
  });
  it("loads approval ownership to correct an uncached wrong-prefix reference", async () => {
    api.get.mockResolvedValue(approval);
    const host = document.createElement("div");
    const root = createRoot(host);
    try {
      await act(async () => { root.render(tree(`[${id}](/PAP/approvals/${id})`, false)); });
      await vi.waitFor(async () => {
        await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
        expect(host.querySelector("a")?.getAttribute("href")).toBe(`/DEMO/approvals/${id}`);
        expect(host.textContent).toContain(title);
      });
    } finally { await act(async () => root.unmount()); }
  });
  it("keeps another company's explicit prefix and hides mismatched cached titles", () => {
    const html = renderToStaticMarkup(tree(`[${id}](/OTHER/approvals/${id})`, true,
      { ...approval, companyId: "other-company" }));
    expect(html).toContain(`href="/OTHER/approvals/${id}"`);
    expect(html).not.toContain(title);
  });
  it("keeps an unavailable approval readable and linked", () => {
    const html = renderToStaticMarkup(tree(`Requested board approval ${id}.`, false));
    expect(html).toContain(`href="/DEMO/approvals/${id}"`);
    expect(html).toContain(id);
  });
  it("leaves a short reference unlinked when its list lookup fails", async () => {
    api.list.mockRejectedValue(new Error("Approval list unavailable"));
    const host = document.createElement("div");
    const root = createRoot(host);
    try {
      await act(async () => { root.render(tree(`Board approval ${id.slice(0, 8)}.`, false)); });
      await vi.waitFor(() => expect(clients.at(-1)?.getQueryState(queryKeys.approvals.list(company.id))?.status).toBe("error"));
      expect(host.querySelector("a")).toBeNull();
      expect(host.textContent).toContain(id.slice(0, 8));
    } finally { await act(async () => root.unmount()); }
  });
  it("loads an uncached title once for repeated references", async () => {
    api.get.mockResolvedValue(approval);
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    try {
      await act(async () => { root.render(tree(`Approval ${id}. Board approval ${id}.`, false)); });
      await vi.waitFor(async () => {
        await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
        expect(host.textContent).toContain(title);
        expect(host.querySelectorAll(`a[href="/DEMO/approvals/${id}"]`)).toHaveLength(2);
      });
      expect(api.get).toHaveBeenCalledTimes(1);
    } finally { await act(async () => root.unmount()); host.remove(); }
  });
  it("keeps a rejected lookup linked and readable without retrying", async () => {
    api.get.mockRejectedValue(new Error("Approval unavailable"));
    const host = document.createElement("div");
    const root = createRoot(host);
    try {
      await act(async () => { root.render(tree(`Board approval ${id}.`, false)); });
      await vi.waitFor(async () => {
        await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
        expect(api.get).toHaveBeenCalledTimes(1);
        expect(clients.at(-1)?.getQueryState(queryKeys.approvals.detail(id))?.status).toBe("error");
      });
      expect(host.querySelector("a")?.getAttribute("href")).toBe(`/DEMO/approvals/${id}`);
      expect(host.textContent).toContain(id);
    } finally { await act(async () => root.unmount()); }
  });

});
