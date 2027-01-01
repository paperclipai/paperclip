// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter, useLocation } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ThemeProvider } from "@/context/ThemeContext";
import { QuestionForm } from "./QuestionForm";

vi.mock("./TaskChatRichInput", () => ({
  TaskChatRichInput: () => <textarea />,
}));

const mockCompanyContext = {
  companies: [
    {
      id: "comp-1",
      name: "Paperclip",
      issuePrefix: "PAP",
      issueCounter: 100,
      status: "active" as const,
      description: null,
      budgetMonthlyCents: 0,
      spentMonthlyCents: 0,
      requireBoardApprovalForNewAgents: false,
      brandColor: null,
      logoAssetId: null,
      logoUrl: null,
      createdAt: "2026-01-01T00:00:00Z",
      updatedAt: "2026-01-01T00:00:00Z",
    },
  ],
  selectedCompanyId: "comp-1",
  selectedCompany: {
    id: "comp-1",
    name: "Paperclip",
    issuePrefix: "PAP",
  },
};

vi.mock("@/context/CompanyContext", () => ({
  useOptionalCompany: () => mockCompanyContext,
  useCompany: () => mockCompanyContext,
}));

function CurrentPath() {
  return <output data-current-path>{useLocation().pathname}</output>;
}

describe("QuestionForm rich Markdown, Record links, and interactive option targets", () => {
  afterEach(() => {
    localStorage.clear();
    document.body.innerHTML = "";
  });

  it("renders links, Record links, inline images, and issue refs across all question fields without toggling selection on link click", async () => {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    const submit = vi.fn();

    try {
      await act(async () => {
        root.render(
          <QueryClientProvider client={queryClient}>
            <ThemeProvider>
              <MemoryRouter initialEntries={["/PAP/issues/PAP-10529"]}>
                <QuestionForm
                    id="wave1-review"
                    questionSet={{
                      schema: "paperclip.question_set.v1",
                      title: "Wave 1 Copy Review",
                      description:
                        "Review [Launch Blog](/PAP/records/item/rec-blog) for PAP-10529.\n\n![Hero card](https://cdn.example.com/hero.png)",
                      questions: [
                        {
                          id: "approval",
                          prompt: "Approve **Wave 1** copy in [Deliverables](/PAP/records/marketing/deliverables?record=rec-thread)?",
                          helpText: "Check [Messaging Brief](/PAP/records/item/rec-brief) and PAP-10520 before picking.",
                          answerMode: "single_select",
                          required: true,
                          options: [
                            {
                              id: "approve",
                              label: "Approve [X Launch Thread](/PAP/records/item/rec-thread) & `blog`",
                              description:
                                "Ships [Launch Blog](/PAP/records/item/rec-blog) with ![Thumb](https://cdn.example.com/thumb.png).",
                              recommended: true,
                            },
                            {
                              id: "revise",
                              label: "Request revisions",
                              description: "Hold until PAP-10530 lands.",
                            },
                          ],
                        },
                      ],
                    }}
                  onSubmit={submit}
                />
              </MemoryRouter>
            </ThemeProvider>
          </QueryClientProvider>,
        );
      });

      // Description renders Record link, auto-linked issue ref, and actual <img> (not text reference)
      expect(host.querySelector('a[data-record-id="rec-blog"]')).not.toBeNull();
      expect(host.querySelector('img[src="https://cdn.example.com/hero.png"]')).not.toBeNull();
      expect(host.querySelector("[data-markdown-image-reference]")).toBeNull();
      expect(host.querySelector('a[href="/PAP/issues/PAP-10529"]')).not.toBeNull();

      // Prompt & helpText render Markdown links and issue refs
      expect(host.querySelector('a[data-record-id="rec-brief"]')).not.toBeNull();
      expect(host.querySelector('a[href="/PAP/issues/PAP-10520"]')).not.toBeNull();

      // Option container is a <div role="radio">, NOT a <button> (valid HTML with nested <a>/<img>)
      const approveOption = host.querySelector<HTMLElement>('[id="wave1-review-approval-approve"]');
      expect(approveOption).not.toBeNull();
      expect(approveOption!.tagName).toBe("DIV");
      expect(approveOption!.getAttribute("role")).toBe("radio");
      expect(approveOption!.getAttribute("aria-checked")).toBe("false");

      // Inline Markdown in option.label and option.description
      const optionLink = approveOption!.querySelector<HTMLAnchorElement>('a[data-record-id="rec-thread"]');
      expect(optionLink).not.toBeNull();
      expect(approveOption!.querySelector("code")?.textContent).toBe("blog");
      expect(approveOption!.querySelector('img[src="https://cdn.example.com/thumb.png"]')).not.toBeNull();

      // Clicking a link inside the option MUST NOT toggle selection
      await act(async () => {
        optionLink!.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
      });
      expect(approveOption!.getAttribute("aria-checked")).toBe("false");

      // Clicking the option body itself DOES select it
      await act(async () => {
        approveOption!.click();
      });
      expect(approveOption!.getAttribute("aria-checked")).toBe("true");

      // Keyboard Space/Enter selects the second option
      const reviseOption = host.querySelector<HTMLElement>('[id="wave1-review-approval-revise"]')!;
      await act(async () => {
        reviseOption.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
      });
      expect(reviseOption.getAttribute("aria-checked")).toBe("true");
      expect(approveOption!.getAttribute("aria-checked")).toBe("false");
    } finally {
      await act(async () => root.unmount());
      host.remove();
    }
  });

  it("makes a page path written as plain text in the card openable", async () => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    try {
      await act(async () => {
        root.render(
          <QueryClientProvider client={queryClient}>
            <ThemeProvider>
              <MemoryRouter initialEntries={["/PAP/issues/PAP-1"]}>
                <QuestionForm
                  id="secret-setup"
                  questionSet={{
                    schema: "paperclip.question_set.v1",
                    title: "Save your key",
                    description: "Company secrets page: /PAP/company/settings/secrets (My secrets).",
                    questions: [{ id: "saved", prompt: "Saved it?", answerMode: "single_select", required: true,
                      options: [{ id: "yes", label: "Saved" }, { id: "no", label: "Not yet" }] }],
                  }}
                  onSubmit={vi.fn()}
                />
                <CurrentPath />
              </MemoryRouter>
            </ThemeProvider>
          </QueryClientProvider>,
        );
      });
      const link = host.querySelector('a[href="/PAP/company/settings/secrets"]');
      expect(link?.textContent).toBe("/PAP/company/settings/secrets");
      const click = new MouseEvent("click", { bubbles: true, cancelable: true });
      await act(async () => { link?.dispatchEvent(click); });
      expect(click.defaultPrevented).toBe(true);
      expect(host.querySelector("[data-current-path]")?.textContent).toBe("/PAP/company/settings/secrets");
    } finally {
      await act(async () => root.unmount());
    }
  });
});
