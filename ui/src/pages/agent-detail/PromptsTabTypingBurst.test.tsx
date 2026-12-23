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

async function renderPromptsTab() {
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
}

async function openSourceEditor() {
  await renderPromptsTab();
  await waitForCondition(() => {
    expect(container!.querySelector('button[aria-label="Edit source for AGENTS.md"]')).toBeTruthy();
  });
  await act(async () => {
    container!.querySelector<HTMLButtonElement>('button[aria-label="Edit source for AGENTS.md"]')!.click();
  });
  await waitForCondition(() => {
    expect(container!.querySelector('[data-testid="instructions-text-editor"]')).toBeTruthy();
  });
  return container!.querySelector<HTMLTextAreaElement>('[data-testid="instructions-text-editor"]')!;
}

function typeEachCharacter(editor: HTMLTextAreaElement, from: string, to: string) {
  const setValue = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!;
  for (let length = from.length + 1; length <= to.length; length += 1) {
    setValue.call(editor, to.slice(0, length));
    editor.dispatchEvent(new Event("input", { bubbles: true }));
  }
}

async function openMarkdownEditor() {
  await renderPromptsTab();
  await waitForCondition(() => {
    expect(container!.querySelector('[aria-label="Edit AGENTS.md contents"]')).toBeTruthy();
  });
  await act(async () => {
    container!.querySelector<HTMLElement>('[aria-label="Edit AGENTS.md contents"]')!.click();
  });
  await waitForCondition(() => {
    expect(container!.querySelector('textarea[aria-label="Mock markdown editor"]')).toBeTruthy();
  });
  return container!.querySelector<HTMLTextAreaElement>('textarea[aria-label="Mock markdown editor"]')!;
}

function captureWindowErrors() {
  globalWithAct.IS_REACT_ACT_ENVIRONMENT = false;
  const reported: unknown[] = [];
  onWindowError = (event: ErrorEvent) => {
    reported.push(event.error);
    event.preventDefault();
  };
  window.addEventListener("error", onWindowError);
  return reported;
}

function docsFolderRow() {
  return container!.querySelector<HTMLElement>('[data-file-tree-path="docs"]');
}

describe("PromptsTab source editor typing", () => {
  it("accepts a long burst of keystrokes without exceeding React's update depth", async () => {
    const editor = await openSourceEditor();

    const reported = captureWindowErrors();
    const typed = "# Agents\n".padEnd(120, "x");
    typeEachCharacter(editor, "# Agents\n", typed);
    await new Promise((resolve) => setTimeout(resolve, 50));

    expect(reported.map(String)).toEqual([]);
    expect(container!.querySelector<HTMLTextAreaElement>('[data-testid="instructions-text-editor"]')?.value).toBe(typed);
  }, 20_000);

  it("keeps a folder the user collapsed closed while they type", async () => {
    const editor = await openSourceEditor();
    await waitForCondition(() => expect(docsFolderRow()?.getAttribute("aria-expanded")).toBe("true"));

    await act(async () => docsFolderRow()!.click());
    expect(docsFolderRow()?.getAttribute("aria-expanded")).toBe("false");

    await act(async () => typeEachCharacter(editor, "# Agents\n", "# Agents\nmore"));

    expect(editor.value).toBe("# Agents\nmore");
    expect(docsFolderRow()?.getAttribute("aria-expanded")).toBe("false");
  });
});

describe("PromptsTab markdown editor typing", () => {
  it("accepts a long burst of markdown editor changes without exceeding React's update depth", async () => {
    const editor = await openMarkdownEditor();
    // The page records a draft only after the user interacts with the editor.
    await act(async () => {
      editor.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true }));
    });

    const reported = captureWindowErrors();
    const typed = "# Agents\n".padEnd(120, "x");
    typeEachCharacter(editor, "# Agents\n", typed);
    await new Promise((resolve) => setTimeout(resolve, 50));

    expect(reported.map(String)).toEqual([]);
    expect(container!.querySelector<HTMLTextAreaElement>('textarea[aria-label="Mock markdown editor"]')?.value).toBe(typed);
  }, 20_000);
});
