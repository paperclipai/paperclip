// @vitest-environment jsdom

import { act, createContext, useContext } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ThemeProvider } from "../context/ThemeContext";
import { MarkdownBody, type MarkdownExternalReferenceMap } from "./MarkdownBody";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

vi.mock("@/lib/router", () => ({
  Link: ({ children, to, ...props }: { children: React.ReactNode; to: string } & React.ComponentProps<"a">) => (
    <a href={to} {...props}>{children}</a>
  ),
  useLocation: () => ({ pathname: "/ACME/issues/ACME-42", search: "", hash: "#document-launch-plan", state: null }),
}));

type MockCompanyContextValue = {
  companies: Array<{ id: string; issuePrefix: string; spentMonthlyCents?: number }>;
  selectedCompanyId?: string;
} | null;

const MockCompanyContext = createContext<MockCompanyContextValue>(null);

vi.mock("../context/CompanyContext", () => ({
  useOptionalCompany: () => useContext(MockCompanyContext),
}));

const LONG_CODE_MARKDOWN = [
  "### Post 2 — LinkedIn `Dotta B`",
  "",
  "```text",
  "You can now talk to any Paperclip agent—running on Claude Code, Codex, OpenCode, Antigravity, or any other connected harness—directly inside Slack.",
  "```",
].join("\n");

let mountedRoot: ReturnType<typeof createRoot> | null = null;
let mountedContainer: HTMLDivElement | null = null;

afterEach(() => {
  if (mountedRoot) {
    act(() => {
      mountedRoot!.unmount();
    });
    mountedRoot = null;
  }
  mountedContainer?.remove();
  mountedContainer = null;
});

function createQueryClient() {
  return new QueryClient({ defaultOptions: { queries: { retry: false } } });
}

describe("MarkdownBody code block horizontal scroll stability", () => {
  it("preserves the <pre> DOM node and horizontal scrollLeft when companies refetches with unchanged prefixes", () => {
    const queryClient = createQueryClient();
    mountedContainer = document.createElement("div");
    document.body.appendChild(mountedContainer);
    mountedRoot = createRoot(mountedContainer);

    const renderTree = (companyValue: MockCompanyContextValue) => (
      <QueryClientProvider client={queryClient}>
        <ThemeProvider>
          <MockCompanyContext.Provider value={companyValue}>
            <MarkdownBody softBreaks={false}>{LONG_CODE_MARKDOWN}</MarkdownBody>
          </MockCompanyContext.Provider>
        </ThemeProvider>
      </QueryClientProvider>
    );

    act(() => {
      mountedRoot!.render(renderTree({
        companies: [{ id: "c1", issuePrefix: "PAP", spentMonthlyCents: 100 }],
        selectedCompanyId: "c1",
      }));
    });

    const preBefore = mountedContainer.querySelector("pre");
    expect(preBefore).not.toBeNull();
    preBefore!.scrollLeft = 240;
    expect(preBefore!.scrollLeft).toBe(240);

    act(() => {
      mountedRoot!.render(renderTree({
        companies: [{ id: "c1", issuePrefix: "PAP", spentMonthlyCents: 250 }],
        selectedCompanyId: "c1",
      }));
    });

    const preAfter = mountedContainer.querySelector("pre");
    expect(preAfter).toBe(preBefore);
    expect(preAfter!.scrollLeft).toBe(240);
  });

  it("preserves the <pre> DOM node and horizontal scrollLeft when externalReferences or onImageClick identity changes", () => {
    const queryClient = createQueryClient();
    mountedContainer = document.createElement("div");
    document.body.appendChild(mountedContainer);
    mountedRoot = createRoot(mountedContainer);

    const renderTree = (externalReferences: MarkdownExternalReferenceMap, onImageClick: (src: string, img: HTMLImageElement) => void) => (
      <QueryClientProvider client={queryClient}>
        <ThemeProvider>
          <MarkdownBody
            softBreaks={false}
            externalReferences={externalReferences}
            onImageClick={onImageClick}
          >
            {LONG_CODE_MARKDOWN}
          </MarkdownBody>
        </ThemeProvider>
      </QueryClientProvider>
    );

    act(() => {
      mountedRoot!.render(renderTree({}, () => {}));
    });

    const preBefore = mountedContainer.querySelector("pre");
    expect(preBefore).not.toBeNull();
    preBefore!.scrollLeft = 180;

    act(() => {
      mountedRoot!.render(renderTree({}, () => {}));
    });

    const preAfter = mountedContainer.querySelector("pre");
    expect(preAfter).toBe(preBefore);
    expect(preAfter!.scrollLeft).toBe(180);
  });
});
