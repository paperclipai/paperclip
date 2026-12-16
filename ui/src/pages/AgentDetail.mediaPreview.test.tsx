// @vitest-environment jsdom

import {
  instructionsBundleMock,
  instructionsFileMock,
  instructionCandidatesMock,
  saveInstructionsFileMock,
  updateInstructionsBundleMock,
  uploadImageMock,
  makeBundle,
  makeFileDetail,
  agent,
  waitForCondition,
} from "./agent-detail/prompts-tab-test-fixtures";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { AgentInstructionsBundle } from "@paperclipai/shared";
import { TooltipProvider } from "@/components/ui/tooltip";
import { ThemeProvider } from "@/context/ThemeContext";
import { queryKeys } from "@/lib/queryKeys";

import { PromptsTab } from "./AgentDetail";

describe("PromptsTab media previews", () => {
  beforeEach(() => {
    instructionsBundleMock.mockReset();
    instructionsFileMock.mockReset();
    instructionCandidatesMock.mockReset();
    saveInstructionsFileMock.mockReset();
    updateInstructionsBundleMock.mockReset();
    uploadImageMock.mockReset();
    instructionCandidatesMock.mockResolvedValue([]);
  });

  afterEach(() => {
    document.body.innerHTML = "";
  });

  it("busts cached SVG preview and markdown image URLs with contentHash after saving and on bundle refresh", async () => {
    let svgContent = "<svg xmlns='http://www.w3.org/2000/svg'><circle r='4'/></svg>";
    let svgHash = "hash-svg-v1";
    const agentsMd = "# Agents\n\n![Logo](assets/logo.svg)\n";

    instructionsBundleMock.mockImplementation(async () => ({
      ...makeBundle("AGENTS.md", ["AGENTS.md", "assets/logo.svg"]),
      files: [
        ...makeBundle("AGENTS.md", ["AGENTS.md"]).files,
        {
          path: "assets/logo.svg",
          size: svgContent.length,
          language: "xml",
          markdown: false,
          isEntryFile: false,
          editable: true,
          deprecated: false,
          virtual: false,
          binary: false,
          contentHash: svgHash,
          createdAt: "2026-12-15T10:00:00.000Z",
          updatedAt: "2026-12-15T10:00:00.000Z",
        },
      ],
    }));

    instructionsFileMock.mockImplementation(async (_id: string, filePath: string) => {
      if (filePath === "assets/logo.svg") {
        return {
          ...makeFileDetail("assets/logo.svg", svgContent, false),
          language: "xml",
          contentHash: svgHash,
        };
      }
      return {
        ...makeFileDetail(filePath, agentsMd, filePath === "AGENTS.md"),
        revision: { id: "revision-1" },
      };
    });

    saveInstructionsFileMock.mockImplementation(async (_id: string, payload: { path: string; content: string }) => {
      svgContent = payload.content;
      svgHash = "hash-svg-v2";
      return {
        ...makeFileDetail(payload.path, payload.content, false),
        language: "xml",
        contentHash: svgHash,
      };
    });

    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    let latestSaveAction: (() => void) | null = null;

    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <ThemeProvider>
            <TooltipProvider>
              <PromptsTab
                agent={agent}
                companyId="company-1"
                onDirtyChange={() => {}}
                onSaveActionChange={(save) => {
                  latestSaveAction = save;
                }}
                onCancelActionChange={() => {}}
                onSavingChange={() => {}}
              />
            </TooltipProvider>
          </ThemeProvider>
        </QueryClientProvider>,
      );
    });

    await waitForCondition(() => {
      const img = container.querySelector("img");
      expect(img?.getAttribute("src")).toContain("path=assets%2Flogo.svg&raw=true");
      expect(img?.getAttribute("src")).toContain("v=hash-svg-v1");
    });

    const svgRow = Array.from(container.querySelectorAll<HTMLElement>(".agent-instruction-file-row")).find((row) =>
      row.textContent?.includes("logo.svg"),
    );
    expect(svgRow).toBeTruthy();
    await act(async () => {
      svgRow!.click();
    });

    await waitForCondition(() => {
      const img = container.querySelector('[data-testid="instructions-image-preview"] img');
      expect(img?.getAttribute("src")).toContain("path=assets%2Flogo.svg&raw=true");
      expect(img?.getAttribute("src")).toContain("v=hash-svg-v1");
    });

    const editButton = container.querySelector('button[aria-label="Edit assets/logo.svg"]') as HTMLButtonElement | null;
    expect(editButton).toBeTruthy();
    await act(async () => {
      editButton!.click();
    });

    await waitForCondition(() => {
      expect(container.querySelector("textarea")).toBeTruthy();
    });

    const updatedSvg = "<svg xmlns='http://www.w3.org/2000/svg'><rect width='12' height='12'/></svg>";
    await act(async () => {
      const textarea = container.querySelector("textarea") as HTMLTextAreaElement;
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
      setter?.call(textarea, updatedSvg);
      textarea.dispatchEvent(new Event("input", { bubbles: true }));
    });

    await waitForCondition(() => {
      expect(latestSaveAction).not.toBeNull();
    });

    await act(async () => {
      latestSaveAction?.();
    });

    await waitForCondition(() => {
      expect(saveInstructionsFileMock).toHaveBeenCalledTimes(1);
    });

    const stopEditingButton = container.querySelector(
      'button[aria-label="Stop editing assets/logo.svg"]',
    ) as HTMLButtonElement | null;
    expect(stopEditingButton).toBeTruthy();
    await act(async () => {
      stopEditingButton!.click();
    });

    await waitForCondition(() => {
      const img = container.querySelector('[data-testid="instructions-image-preview"] img');
      expect(img?.getAttribute("src")).toContain("path=assets%2Flogo.svg&raw=true");
      expect(img?.getAttribute("src")).toContain("v=hash-svg-v2");
      expect(img?.getAttribute("src")).not.toContain("v=hash-svg-v1");
    });

    const refreshedBundle: AgentInstructionsBundle = await instructionsBundleMock();
    await act(async () => {
      queryClient.setQueryData(queryKeys.agents.instructionsBundle(agent.id), {
        ...refreshedBundle,
        files: refreshedBundle.files.map((file) =>
          file.path === "assets/logo.svg" ? { ...file, contentHash: "hash-svg-v3" } : file,
        ),
      });
    });
    await waitForCondition(() => {
      const img = container.querySelector('[data-testid="instructions-image-preview"] img');
      expect(img?.getAttribute("src")).toContain("v=hash-svg-v3");
    });

    const entryRow = Array.from(container.querySelectorAll<HTMLElement>(".agent-instruction-file-row")).find((row) =>
      row.textContent?.includes("AGENTS.md"),
    );
    expect(entryRow).toBeTruthy();
    await act(async () => {
      entryRow!.click();
    });

    await waitForCondition(() => {
      const img = container.querySelector("img");
      expect(img?.getAttribute("src")).toContain("path=assets%2Flogo.svg&raw=true");
      expect(img?.getAttribute("src")).toContain("v=hash-svg-v3");
    });

    act(() => root.unmount());
  });
});
