// @vitest-environment jsdom

import {
  instructionsBundleMock,
  instructionsFileMock,
  instructionCandidatesMock,
  makeBundle,
  makeFileDetail,
  agent,
  waitForCondition,
} from "./prompts-tab-test-fixtures";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { TooltipProvider } from "@/components/ui/tooltip";
import { ThemeProvider } from "@/context/ThemeContext";

import { PromptsTab } from "../AgentDetail";

const globalWithAct = globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean };

let root: Root | null = null;
let container: HTMLDivElement | null = null;
let onWindowError: ((event: ErrorEvent) => void) | null = null;

beforeEach(() => {
  instructionsBundleMock.mockReset();
  instructionsFileMock.mockReset();
  instructionCandidatesMock.mockReset();
  instructionCandidatesMock.mockResolvedValue([]);
  globalWithAct.IS_REACT_ACT_ENVIRONMENT = true;
});

afterEach(() => {
  globalWithAct.IS_REACT_ACT_ENVIRONMENT = true;
  if (onWindowError) window.removeEventListener("error", onWindowError);
  onWindowError = null;
  if (root) act(() => root!.unmount());
  root = null;
  container?.remove();
  container = null;
  document.body.innerHTML = "";
});

describe("PromptsTab source editor typing", () => {
  it("accepts a long burst of keystrokes without exceeding React's update depth", async () => {
    const bundle = makeBundle("AGENTS.md", ["AGENTS.md", "docs/notes.md"]);
    instructionsBundleMock.mockResolvedValue(bundle);
    instructionsFileMock.mockImplementation(async (_id: string, filePath: string) =>
      makeFileDetail(filePath, "# Agents\n", filePath === bundle.entryFile),
    );

    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });

    await act(async () => {
      root!.render(
        <QueryClientProvider client={queryClient}>
          <ThemeProvider>
            <TooltipProvider>
              <PromptsTab
                agent={agent}
                companyId="company-1"
                onDirtyChange={() => {}}
                onSaveActionChange={() => {}}
                onCancelActionChange={() => {}}
                onSavingChange={() => {}}
              />
            </TooltipProvider>
          </ThemeProvider>
        </QueryClientProvider>,
      );
    });

    await waitForCondition(() => {
      expect(container!.querySelector('button[aria-label="Edit source for AGENTS.md"]')).toBeTruthy();
    });
    await act(async () => {
      container!.querySelector<HTMLButtonElement>('button[aria-label="Edit source for AGENTS.md"]')!.click();
    });
    await waitForCondition(() => {
      expect(container!.querySelector('[data-testid="instructions-text-editor"]')).toBeTruthy();
    });
    const editor = container!.querySelector<HTMLTextAreaElement>('[data-testid="instructions-text-editor"]')!;

    // Deliver keystrokes back to back, like fast typing, key repeat or a
    // paste-by-character tool, with no idle time for React to settle.
    globalWithAct.IS_REACT_ACT_ENVIRONMENT = false;
    const reported: unknown[] = [];
    onWindowError = (event: ErrorEvent) => {
      reported.push(event.error);
      event.preventDefault();
    };
    window.addEventListener("error", onWindowError);
    const setValue = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!;
    const typed = "# Agents\n".padEnd(120, "x");
    for (let length = "# Agents\n".length + 1; length <= typed.length; length += 1) {
      setValue.call(editor, typed.slice(0, length));
      editor.dispatchEvent(new Event("input", { bubbles: true }));
    }
    await new Promise((resolve) => setTimeout(resolve, 50));

    expect(reported.map(String)).toEqual([]);
    expect(container!.querySelector<HTMLTextAreaElement>('[data-testid="instructions-text-editor"]')?.value).toBe(typed);
  }, 20_000);
});
