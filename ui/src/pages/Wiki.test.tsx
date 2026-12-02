// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, type ComponentProps, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import type { WikiPageSummary } from "@paperclipai/shared";
import { ThemeProvider } from "../context/ThemeContext";
import { WikiBody, WikiTree } from "./WikiContent";

vi.mock("../lib/router", () => ({
  Link: ({ to, ...props }: ComponentProps<"a"> & { to: string; children: ReactNode }) => <a href={to} {...props} />,
  useLocation: () => ({ pathname: "/PAP/wiki/operations", search: "", hash: "", state: null }),
}));

const page = (id: string, title: string, extra: Partial<WikiPageSummary> = {}): WikiPageSummary => ({
  id, title, slug: id, companyId: "company", documentId: id, sortOrder: 0, section: "company",
  parentPageId: null, keeperAgentId: null, keeper: null, createdAt: "", updatedAt: "", ...extra,
});

it("renders nested company pages, separate agent notes and links to rendered Markdown headings", async () => {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const pages = [
    page("operations", "Operations"),
    page("ownership", "Who owns what", { parentPageId: "operations" }),
    page("bach-notes", "Bach’s notes", { section: "agent_notes" }),
  ];
  try {
    await act(async () => root.render(
      <QueryClientProvider client={new QueryClient()}>
        <ThemeProvider>
          <WikiTree pages={pages} currentId="operations" />
          <WikiBody body={"## Setup\n\n### **Escalation**\n\n```md\n## Example only\n```"} />
        </ThemeProvider>
      </QueryClientProvider>,
    ));
    expect(container.querySelector('[aria-label="Pages"] li li a')?.textContent).toBe("Who owns what");
    expect(container.querySelector('[aria-current="page"]')?.textContent).toBe("Operations");
    expect(container.querySelector('[aria-label="Agent notes"] li a')?.getAttribute("href")).toBe("/wiki/bach-notes");
    const links = Array.from(container.querySelectorAll<HTMLAnchorElement>('[aria-label="On this page"] a'));
    expect(links.map((link) => link.textContent)).toEqual(["Setup", "Escalation"]);
    expect(links.map((link) => document.querySelector(link.hash)?.tagName)).toEqual(["H2", "H3"]);
  } finally {
    await act(async () => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  }
});
