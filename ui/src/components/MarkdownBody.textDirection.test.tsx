// @vitest-environment node

import type { ReactNode } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { ThemeProvider } from "../context/ThemeContext";
import { MarkdownBody } from "./MarkdownBody";
import { MarkdownWordStreaming } from "./MarkdownWordStreaming";

vi.mock("@/lib/router", () => ({
  Link: ({ children, to, ...props }: { children: ReactNode; to: string } & React.ComponentProps<"a">) => (
    <a href={to} {...props}>{children}</a>
  ),
  useLocation: () => ({ pathname: "/ACME/issues/ACME-1", search: "", hash: "", state: null }),
}));

vi.mock("../context/CompanyContext", () => ({
  useOptionalCompany: () => null,
}));

function renderMarkdown(children: string, streaming = false) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return renderToStaticMarkup(
    <QueryClientProvider client={queryClient}>
      <ThemeProvider>
        <MarkdownWordStreaming.Provider value={streaming}>
          <MarkdownBody>{children}</MarkdownBody>
        </MarkdownWordStreaming.Provider>
      </ThemeProvider>
    </QueryClientProvider>,
  );
}

describe("MarkdownBody text direction", () => {
  it("renders right-to-left paragraphs, lists, and quotes with dir=rtl", () => {
    const html = renderMarkdown([
      "این متن فارسی با کلمه Figma است.",
      "",
      "- مورد اول",
      "- مورد دوم",
      "",
      "> نقل قول",
    ].join("\n"));
    expect(html).toMatch(/<p dir="rtl"[^>]*>این متن فارسی/);
    expect(html).toMatch(/<ul dir="rtl"/);
    expect(html).toMatch(/<blockquote dir="rtl"/);
    expect(html).not.toMatch(/<li dir=/);
  });

  it("adds no dir attribute to left-to-right markdown", () => {
    const html = renderMarkdown("A paragraph with one فارسی word.\n\n- First\n- Second\n\n> Quote");
    expect(html).not.toContain("dir=");
  });

  it("keeps the direction when words stream in", () => {
    const html = renderMarkdown("سلام دنیا", true);
    expect(html).toMatch(/<p dir="rtl"/);
    expect(html).toContain("conversation-stream-word");
  });
});
