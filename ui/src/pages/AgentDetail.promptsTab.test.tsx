// @vitest-environment jsdom

import { act } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Agent, AgentInstructionsBundle } from "@paperclipai/shared";
import { TooltipProvider } from "@/components/ui/tooltip";
import { ApiError } from "@/api/client";
import { ThemeProvider } from "@/context/ThemeContext";
import { queryKeys } from "@/lib/queryKeys";

const instructionsBundleMock = vi.fn();
const instructionsFileMock = vi.fn();
const instructionCandidatesMock = vi.fn();
const saveInstructionsFileMock = vi.fn();
const updateInstructionsBundleMock = vi.fn();

vi.mock("@/api/agents", async () => {
  const actual = await vi.importActual<typeof import("@/api/agents")>("@/api/agents");
  return {
    agentsApi: {
      ...actual.agentsApi,
      instructionsBundle: (...args: unknown[]) => instructionsBundleMock(...args),
      instructionsFile: (...args: unknown[]) => instructionsFileMock(...args),
      instructionCandidates: (...args: unknown[]) => instructionCandidatesMock(...args),
      saveInstructionsFile: (...args: unknown[]) => saveInstructionsFileMock(...args),
      updateInstructionsBundle: (...args: unknown[]) => updateInstructionsBundleMock(...args),
    },
  };
});

vi.mock("@/context/CompanyContext", () => ({
  useCompany: () => ({ selectedCompanyId: "company-1", companies: [] }),
  useOptionalCompany: () => ({ selectedCompanyId: "company-1", companies: [] }),
}));

vi.mock("@/context/SidebarContext", () => ({
  useSidebar: () => ({ isMobile: false }),
}));

vi.mock("@/adapters/use-adapter-capabilities", () => ({
  useAdapterCapabilities: () => () => ({ supportsInstructionsBundle: true }),
}));

const uploadImageMock = vi.hoisted(() => vi.fn());

vi.mock("@/api/assets", () => ({
  assetsApi: {
    uploadImage: (...args: unknown[]) => uploadImageMock(...args),
  },
}));

vi.mock("@/components/MarkdownEditor", () => ({
  MarkdownEditor: ({
    value,
    onChange,
    imageUploadHandler,
  }: {
    value: string;
    onChange: (value: string) => void;
    imageUploadHandler?: (file: File) => Promise<string>;
  }) => (
    <textarea
      aria-label="Mock markdown editor"
      value={value}
      onChange={(event) => onChange(event.target.value)}
      onDrop={(event) => {
        const file = event.dataTransfer?.files?.[0];
        if (!file || !imageUploadHandler) return;
        void imageUploadHandler(file).then((src) => {
          onChange(`${value}\n\n![${file.name}](${src})\n`);
        });
      }}
    />
  ),
}));

import { PromptsTab } from "./AgentDetail";

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

function makeBundle(entryFile: string, filePaths: string[]): AgentInstructionsBundle {
  return {
    agentId: "agent-1",
    companyId: "company-1",
    mode: "managed",
    rootPath: "/managed/agent-1",
    managedRootPath: "/managed/agent-1",
    entryFile,
    resolvedEntryPath: `/managed/agent-1/${entryFile}`,
    editable: true,
    warnings: [],
    legacyPromptTemplateActive: false,
    legacyBootstrapPromptTemplateActive: false,
    persistence: "agent_files",
    files: filePaths.map((filePath) => ({
      path: filePath,
      size: 24,
      language: filePath.endsWith(".md") ? "markdown" : "text",
      markdown: filePath.endsWith(".md"),
      isEntryFile: filePath === entryFile,
      editable: true,
      deprecated: false,
      virtual: false,
      binary: false,
      contentHash: `hash-${filePath}`,
      createdAt: "2026-12-15T10:00:00.000Z",
      updatedAt: "2026-12-15T10:00:00.000Z",
    })),
  };
}

function makeFileDetail(filePath: string, content: string, isEntryFile: boolean) {
  return {
    path: filePath,
    size: content.length,
    language: filePath.endsWith(".md") ? "markdown" : "text",
    markdown: filePath.endsWith(".md"),
    isEntryFile,
    editable: true,
    deprecated: false,
    virtual: false,
    binary: false,
    content,
    contentHash: `hash-${filePath}`,
    createdAt: "2026-12-15T10:00:00.000Z",
    updatedAt: "2026-12-15T10:00:00.000Z",
  };
}

const agent = {
  id: "agent-1",
  companyId: "company-1",
  name: "Mayer",
  urlKey: "mayer",
  adapterType: "claude_local",
  adapterConfig: { instructionsEntryFile: "AGENTS.md" },
} as unknown as Agent;

async function waitForCondition(assertion: () => void, timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs;
  let lastError: unknown;
  while (Date.now() < deadline) {
    try {
      assertion();
      return;
    } catch (error) {
      lastError = error;
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 10));
      });
    }
  }
  assertion();
  throw lastError;
}

describe("PromptsTab selection and draft preservation on bundle refresh", () => {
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

  it("keeps a dirty supporting-file draft bound to its original file when a bundle refresh changes entryFile", async () => {
    let currentBundle = makeBundle("AGENTS.md", ["AGENTS.md", "SOUL.md", "notes/context.txt"]);
    const fileContents: Record<string, string> = {
      "AGENTS.md": "# Agents\n",
      "SOUL.md": "# Soul\n",
      "notes/context.txt": "Original supporting notes",
    };

    instructionsBundleMock.mockImplementation(async () => currentBundle);
    instructionsFileMock.mockImplementation(async (_id: string, filePath: string) =>
      makeFileDetail(filePath, fileContents[filePath] ?? "", filePath === currentBundle.entryFile),
    );
    saveInstructionsFileMock.mockImplementation(
      async (_id: string, payload: { path: string; content: string }) => {
        fileContents[payload.path] = payload.content;
        return makeFileDetail(payload.path, payload.content, payload.path === currentBundle.entryFile);
      },
    );

    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    let latestSaveAction: (() => void) | null = null;
    let latestDirty = false;

    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <ThemeProvider>
            <TooltipProvider>
              <PromptsTab
                agent={agent}
                companyId="company-1"
                onDirtyChange={(dirty) => {
                  latestDirty = dirty;
                }}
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
      const notesRow = Array.from(
        container.querySelectorAll<HTMLElement>(".agent-instruction-file-row"),
      ).find((row) => row.textContent?.includes("context.txt"));
      expect(notesRow).toBeTruthy();
    });

    // Select the supporting file notes/context.txt in the file tree.
    const notesButton = Array.from(
      container.querySelectorAll<HTMLElement>(".agent-instruction-file-row"),
    ).find((row) => row.textContent?.includes("context.txt"));
    await act(async () => {
      notesButton!.click();
    });

    await waitForCondition(() => {
      expect(container.querySelector('button[aria-label="Edit notes/context.txt"]')).toBeTruthy();
    });

    // Enter edit mode on notes/context.txt and type an unsaved draft.
    const editButton = container.querySelector('button[aria-label="Edit notes/context.txt"]') as HTMLButtonElement | null;
    await act(async () => {
      editButton!.click();
    });

    await waitForCondition(() => {
      const textarea = container.querySelector("textarea") as HTMLTextAreaElement | null;
      expect(textarea).toBeTruthy();
      expect(textarea!.value).toBe("Original supporting notes");
    });

    const textarea = container.querySelector("textarea") as HTMLTextAreaElement;
    await act(async () => {
      const valueSetter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
      valueSetter?.call(textarea, "Unsaved supporting draft");
      textarea.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await waitForCondition(() => {
      expect(latestDirty).toBe(true);
    });

    // Another operator changes the persisted entry file from AGENTS.md to SOUL.md,
    // and the bundle query refreshes.
    const bundleCallsBeforeRefresh = instructionsBundleMock.mock.calls.length;
    currentBundle = makeBundle("SOUL.md", ["AGENTS.md", "SOUL.md", "notes/context.txt"]);
    await act(async () => {
      await queryClient.refetchQueries({ queryKey: queryKeys.agents.instructionsBundle(agent.id) });
    });

    // Selection must stay on notes/context.txt, the draft must remain visible,
    // and the file tree must reflect the refreshed bundle (SOUL.md is now ROOT).
    await waitForCondition(() => {
      expect(instructionsBundleMock.mock.calls.length).toBeGreaterThan(bundleCallsBeforeRefresh);
      const soulRow = Array.from(
        container.querySelectorAll<HTMLElement>(".agent-instruction-file-row"),
      ).find((row) => row.textContent?.includes("SOUL.md"));
      expect(soulRow?.textContent).toContain("ROOT");
    });
    expect(container.querySelector('button[aria-label="Stop editing notes/context.txt"]')).toBeTruthy();
    expect((container.querySelector("textarea") as HTMLTextAreaElement | null)?.value).toBe(
      "Unsaved supporting draft",
    );
    expect(container.textContent).toContain("SOUL.md");
    expect(container.textContent).toContain("context.txt");

    // Saving must write to notes/context.txt without overwriting the new entryFile.
    expect(latestSaveAction).toBeTruthy();
    await act(async () => {
      latestSaveAction!();
    });

    await waitForCondition(() => {
      expect(saveInstructionsFileMock).toHaveBeenCalledTimes(1);
    });
    expect(updateInstructionsBundleMock).not.toHaveBeenCalled();
    expect(saveInstructionsFileMock).toHaveBeenCalledWith(
      "agent-1",
      expect.objectContaining({
        path: "notes/context.txt",
        content: "Unsaved supporting draft",
        baseHash: "hash-notes/context.txt",
      }),
      "company-1",
    );

    act(() => root.unmount());
    queryClient.clear();
  });

  it("refreshes the file tree and selection when entryFile changes externally with no active draft", async () => {
    let currentBundle = makeBundle("AGENTS.md", ["AGENTS.md", "notes/context.txt"]);
    instructionsBundleMock.mockImplementation(async () => currentBundle);
    instructionsFileMock.mockImplementation(async (_id: string, filePath: string) =>
      makeFileDetail(filePath, `Content for ${filePath}`, filePath === currentBundle.entryFile),
    );

    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    await act(async () => {
      root.render(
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
      expect(container.querySelector('button[aria-label="Edit AGENTS.md"]')).toBeTruthy();
    });

    // External operator replaces AGENTS.md with SOUL.md as the new entry file.
    currentBundle = makeBundle("SOUL.md", ["SOUL.md", "notes/context.txt"]);
    await act(async () => {
      await queryClient.refetchQueries({ queryKey: queryKeys.agents.instructionsBundle(agent.id) });
    });

    await waitForCondition(() => {
      expect(container.textContent).toContain("SOUL.md");
      expect(container.textContent).toContain("context.txt");
      expect(container.querySelector('button[aria-label="Edit SOUL.md"]')).toBeTruthy();
    });

    act(() => root.unmount());
    queryClient.clear();
  });

  it("retains a dirty supporting-file draft on real 409 conflict after deletion and lets the user explicitly recreate the file", async () => {
    let currentBundle = makeBundle("AGENTS.md", ["AGENTS.md", "notes/context.txt"]);
    const fileContents: Record<string, string> = {
      "AGENTS.md": "# Agents\n",
      "notes/context.txt": "Original supporting notes",
    };

    instructionsBundleMock.mockImplementation(async () => currentBundle);
    instructionsFileMock.mockImplementation(async (_id: string, filePath: string) =>
      makeFileDetail(filePath, fileContents[filePath] ?? "", filePath === currentBundle.entryFile),
    );
    saveInstructionsFileMock.mockImplementation(
      async (_id: string, payload: { path: string; content: string; baseHash?: string | null }) => {
        const currentHash = currentBundle.files.find((file) => file.path === payload.path)?.contentHash ?? null;
        if ((payload.baseHash ?? null) !== currentHash) {
          throw new ApiError("This file changed since it was read. Reload before saving.", 409, {
            error: "This file changed since it was read. Reload before saving.",
            code: "AGENT_FILE_CONFLICT",
            details: {
              code: "AGENT_FILE_CONFLICT",
              path: payload.path,
              currentHash,
            },
          });
        }
        fileContents[payload.path] = payload.content;
        const nextFile = {
          ...makeFileDetail(payload.path, payload.content, payload.path === currentBundle.entryFile),
          contentHash: `hash-${payload.path}-recreated`,
        };
        currentBundle = {
          ...currentBundle,
          files: [
            ...currentBundle.files.filter((file) => file.path !== payload.path),
            {
              path: nextFile.path,
              size: nextFile.size,
              language: nextFile.language,
              markdown: nextFile.markdown,
              isEntryFile: nextFile.isEntryFile,
              editable: nextFile.editable,
              deprecated: nextFile.deprecated,
              virtual: nextFile.virtual,
              binary: nextFile.binary,
              contentHash: nextFile.contentHash,
              createdAt: nextFile.createdAt,
              updatedAt: nextFile.updatedAt,
            },
          ],
        };
        return nextFile;
      },
    );

    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    let latestSaveAction: (() => void) | null = null;
    let latestDirty = false;

    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <ThemeProvider>
            <TooltipProvider>
              <PromptsTab
                agent={agent}
                companyId="company-1"
                onDirtyChange={(dirty) => {
                  latestDirty = dirty;
                }}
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
      const notesRow = Array.from(
        container.querySelectorAll<HTMLElement>(".agent-instruction-file-row"),
      ).find((row) => row.textContent?.includes("context.txt"));
      expect(notesRow).toBeTruthy();
    });

    const notesRow = Array.from(
      container.querySelectorAll<HTMLElement>(".agent-instruction-file-row"),
    ).find((row) => row.textContent?.includes("context.txt"));
    await act(async () => {
      notesRow!.click();
    });

    await waitForCondition(() => {
      expect(container.querySelector('button[aria-label="Edit notes/context.txt"]')).toBeTruthy();
    });

    const editButton = container.querySelector('button[aria-label="Edit notes/context.txt"]') as HTMLButtonElement;
    await act(async () => {
      editButton.click();
    });

    await waitForCondition(() => {
      expect(container.querySelector("textarea")).toBeTruthy();
    });

    const textarea = container.querySelector("textarea") as HTMLTextAreaElement;
    await act(async () => {
      const valueSetter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
      valueSetter?.call(textarea, "Draft after external removal");
      textarea.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await waitForCondition(() => {
      expect(latestDirty).toBe(true);
    });

    // External operator switches entryFile to SOUL.md and deletes notes/context.txt.
    currentBundle = makeBundle("SOUL.md", ["SOUL.md"]);
    delete fileContents["notes/context.txt"];
    await act(async () => {
      await queryClient.refetchQueries({ queryKey: queryKeys.agents.instructionsBundle(agent.id) });
    });

    await waitForCondition(() => {
      expect(container.textContent).toContain("SOUL.md");
      expect(container.textContent).toContain("context.txt");
      expect(container.querySelector('[role="alert"]')?.textContent).toContain("notes/context.txt was deleted");
    });
    expect(container.querySelector('button[aria-label="Stop editing notes/context.txt"]')).toBeTruthy();
    expect((container.querySelector("textarea") as HTMLTextAreaElement | null)?.value).toBe(
      "Draft after external removal",
    );
    expect(saveInstructionsFileMock).not.toHaveBeenCalled();

    // Normal Save submits the original baseHash (never silently recreating the deleted file)
    // and receives the real HTTP 409 AGENT_FILE_CONFLICT contract.
    expect(latestSaveAction).toBeTruthy();
    await act(async () => {
      latestSaveAction!();
    });

    await waitForCondition(() => {
      expect(saveInstructionsFileMock).toHaveBeenCalledTimes(1);
      expect(container.querySelector('[role="alert"]')?.textContent).toContain(
        "This file changed since it was read. Reload before saving.",
      );
    });
    expect(saveInstructionsFileMock).toHaveBeenNthCalledWith(
      1,
      "agent-1",
      expect.objectContaining({
        path: "notes/context.txt",
        content: "Draft after external removal",
        baseHash: "hash-notes/context.txt",
      }),
      "company-1",
    );
    // Draft is preserved after the 409 response.
    expect((container.querySelector("textarea") as HTMLTextAreaElement | null)?.value).toBe(
      "Draft after external removal",
    );
    expect(latestDirty).toBe(true);

    // Explicit user recovery: click "Recreate file" to save with baseHash: null.
    const recreateButton = Array.from(container.querySelectorAll("button")).find(
      (button) => button.textContent === "Recreate file",
    );
    expect(recreateButton).toBeTruthy();
    await act(async () => {
      recreateButton!.click();
    });

    await waitForCondition(() => {
      expect(saveInstructionsFileMock).toHaveBeenCalledTimes(2);
      expect(latestDirty).toBe(false);
    });
    expect(saveInstructionsFileMock).toHaveBeenNthCalledWith(
      2,
      "agent-1",
      expect.objectContaining({
        path: "notes/context.txt",
        content: "Draft after external removal",
        baseHash: null,
      }),
      "company-1",
    );
    expect(container.querySelector('[role="alert"]')).toBeNull();
    expect(fileContents["notes/context.txt"]).toBe("Draft after external removal");

    act(() => root.unmount());
    queryClient.clear();
  });

  it("lets the user discard a deleted supporting-file draft after a 409 conflict without recreating the file", async () => {
    let currentBundle = makeBundle("AGENTS.md", ["AGENTS.md", "notes/context.txt"]);
    const fileContents: Record<string, string> = {
      "AGENTS.md": "# Agents\n",
      "notes/context.txt": "Original supporting notes",
    };

    instructionsBundleMock.mockImplementation(async () => currentBundle);
    instructionsFileMock.mockImplementation(async (_id: string, filePath: string) =>
      makeFileDetail(filePath, fileContents[filePath] ?? "", filePath === currentBundle.entryFile),
    );
    saveInstructionsFileMock.mockImplementation(
      async (_id: string, payload: { path: string; content: string; baseHash?: string | null }) => {
        const currentHash = currentBundle.files.find((file) => file.path === payload.path)?.contentHash ?? null;
        if ((payload.baseHash ?? null) !== currentHash) {
          throw new ApiError("This file changed since it was read. Reload before saving.", 409, {
            error: "This file changed since it was read. Reload before saving.",
            code: "AGENT_FILE_CONFLICT",
            details: {
              code: "AGENT_FILE_CONFLICT",
              path: payload.path,
              currentHash,
            },
          });
        }
        return makeFileDetail(payload.path, payload.content, payload.path === currentBundle.entryFile);
      },
    );

    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    let latestSaveAction: (() => void) | null = null;
    let latestDirty = false;

    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <ThemeProvider>
            <TooltipProvider>
              <PromptsTab
                agent={agent}
                companyId="company-1"
                onDirtyChange={(dirty) => {
                  latestDirty = dirty;
                }}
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
      const notesRow = Array.from(
        container.querySelectorAll<HTMLElement>(".agent-instruction-file-row"),
      ).find((row) => row.textContent?.includes("context.txt"));
      expect(notesRow).toBeTruthy();
    });

    const notesRow = Array.from(
      container.querySelectorAll<HTMLElement>(".agent-instruction-file-row"),
    ).find((row) => row.textContent?.includes("context.txt"));
    await act(async () => {
      notesRow!.click();
    });

    await waitForCondition(() => {
      expect(container.querySelector('button[aria-label="Edit notes/context.txt"]')).toBeTruthy();
    });

    await act(async () => {
      (container.querySelector('button[aria-label="Edit notes/context.txt"]') as HTMLButtonElement).click();
    });

    await waitForCondition(() => {
      expect(container.querySelector("textarea")).toBeTruthy();
    });

    const textarea = container.querySelector("textarea") as HTMLTextAreaElement;
    await act(async () => {
      const valueSetter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
      valueSetter?.call(textarea, "Draft to discard");
      textarea.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await waitForCondition(() => {
      expect(latestDirty).toBe(true);
    });

    // File is deleted on the server before the client bundle refreshes; Save hits 409 directly.
    currentBundle = makeBundle("AGENTS.md", ["AGENTS.md"]);
    delete fileContents["notes/context.txt"];

    await act(async () => {
      latestSaveAction!();
    });

    await waitForCondition(() => {
      expect(saveInstructionsFileMock).toHaveBeenCalledTimes(1);
      expect(container.querySelector('[role="alert"]')?.textContent).toContain("notes/context.txt was deleted");
    });
    expect((container.querySelector("textarea") as HTMLTextAreaElement | null)?.value).toBe("Draft to discard");

    const discardButton = Array.from(container.querySelectorAll("button")).find(
      (button) => button.textContent === "Discard draft",
    );
    expect(discardButton).toBeTruthy();
    await act(async () => {
      discardButton!.click();
    });

    await waitForCondition(() => {
      expect(latestDirty).toBe(false);
      expect(container.querySelector('button[aria-label="Edit AGENTS.md"]')).toBeTruthy();
    });
    expect(saveInstructionsFileMock).toHaveBeenCalledTimes(1);
    expect(container.querySelector('[role="alert"]')).toBeNull();

    act(() => root.unmount());
    queryClient.clear();
  });

  it("keeps Save disabled after opening edit mode, then enables it when an image is dropped first and keeps that image after reload", async () => {
    const imagePath = "/api/companies/company-1/assets/images/diagram.png";
    const fileContents: Record<string, string> = {
      "AGENTS.md": "# Agents\n",
    };
    instructionsBundleMock.mockImplementation(async () => makeBundle("AGENTS.md", ["AGENTS.md"]));
    instructionsFileMock.mockImplementation(async (_id: string, filePath: string) =>
      makeFileDetail(filePath, fileContents[filePath] ?? "", true),
    );
    saveInstructionsFileMock.mockImplementation(
      async (_id: string, payload: { path: string; content: string }) => {
        fileContents[payload.path] = payload.content;
        return makeFileDetail(payload.path, payload.content, true);
      },
    );
    uploadImageMock.mockResolvedValue({
      id: "asset-1",
      contentPath: imagePath,
    });

    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    let latestSaveAction: (() => void) | null = null;
    let latestDirty = false;

    const renderTab = () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <ThemeProvider>
            <TooltipProvider>
              <PromptsTab
                agent={agent}
                companyId="company-1"
                onDirtyChange={(dirty) => {
                  latestDirty = dirty;
                }}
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
    };

    await act(async () => {
      renderTab();
    });

    await waitForCondition(() => {
      expect(container.querySelector('button[aria-label="Edit AGENTS.md"]')).toBeTruthy();
    });

    await act(async () => {
      (container.querySelector('button[aria-label="Edit AGENTS.md"]') as HTMLButtonElement).click();
    });

    await waitForCondition(() => {
      const textarea = container.querySelector("textarea") as HTMLTextAreaElement | null;
      expect(textarea?.value).toBe("# Agents\n");
    });
    expect(latestDirty).toBe(false);
    expect(latestSaveAction).toBeNull();

    const textarea = container.querySelector("textarea") as HTMLTextAreaElement;
    const image = new File(["png"], "diagram.png", { type: "image/png" });
    const drop = new Event("drop", { bubbles: true, cancelable: true });
    Object.defineProperty(drop, "dataTransfer", {
      configurable: true,
      value: { types: ["Files"], files: [image] },
    });
    await act(async () => {
      textarea.dispatchEvent(drop);
    });

    await waitForCondition(() => {
      expect(latestDirty).toBe(true);
      expect(latestSaveAction).toBeTypeOf("function");
      expect((container.querySelector("textarea") as HTMLTextAreaElement | null)?.value).toContain(imagePath);
    });

    await act(async () => {
      latestSaveAction!();
    });

    await waitForCondition(() => {
      expect(saveInstructionsFileMock).toHaveBeenCalledTimes(1);
    });
    expect(saveInstructionsFileMock).toHaveBeenCalledWith(
      "agent-1",
      expect.objectContaining({
        path: "AGENTS.md",
        content: expect.stringContaining(`![diagram.png](${imagePath})`),
      }),
      "company-1",
    );

    await act(async () => {
      (container.querySelector('button[aria-label="Stop editing AGENTS.md"]') as HTMLButtonElement).click();
    });
    await waitForCondition(() => {
      expect(container.querySelector('button[aria-label="Edit AGENTS.md"]')).toBeTruthy();
      expect(container.querySelector("img")?.getAttribute("src")).toBe(imagePath);
    });

    act(() => root.unmount());
    queryClient.clear();
    latestDirty = false;
    latestSaveAction = null;

    const reloaded = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const reloadRoot = createRoot(container);
    await act(async () => {
      reloadRoot.render(
        <QueryClientProvider client={reloaded}>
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
      expect(container.querySelector("img")?.getAttribute("src")).toBe(imagePath);
    });
    expect(latestDirty).toBe(false);

    act(() => reloadRoot.unmount());
    reloaded.clear();
  });

  it("does not offer a blank editor that can overwrite saved instructions when the bundle request fails", async () => {
    const savedInstructions = "# Agents\n\nExisting saved instructions.\n";
    let bundleFails = true;
    instructionsBundleMock.mockImplementation(async () => {
      if (bundleFails) throw new Error("Bundle request failed");
      return makeBundle("AGENTS.md", ["AGENTS.md"]);
    });
    instructionsFileMock.mockImplementation(async (_id: string, filePath: string) => ({
      ...makeFileDetail(filePath, savedInstructions, true),
      revision: { id: "revision-1" },
    }));
    saveInstructionsFileMock.mockImplementation(async (_id: string, payload: { path: string; content: string }) =>
      makeFileDetail(payload.path, payload.content, true),
    );

    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    let latestSaveAction: (() => void) | null = null;
    let latestDirty = false;

    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <ThemeProvider>
            <TooltipProvider>
              <PromptsTab
                agent={agent}
                companyId="company-1"
                onDirtyChange={(dirty) => {
                  latestDirty = dirty;
                }}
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

    // The entry file loads, but the bundle request fails: the tab must show the
    // load error instead of an empty editable document.
    await waitForCondition(() => {
      expect(instructionsFileMock).toHaveBeenCalled();
      expect(container.querySelector('[role="alert"]')?.textContent).toContain("Couldn't load instruction files");
    });
    expect(container.querySelector("textarea")).toBeNull();
    expect(container.querySelector('button[aria-label="Edit AGENTS.md"]')).toBeNull();
    expect(latestDirty).toBe(false);
    expect(latestSaveAction).toBeNull();
    expect(saveInstructionsFileMock).not.toHaveBeenCalled();

    // Once the bundle loads, editing starts from the saved content, not a blank base.
    bundleFails = false;
    const retryButton = Array.from(container.querySelectorAll("button")).find((button) => button.textContent === "Retry");
    expect(retryButton).toBeTruthy();
    await act(async () => {
      retryButton!.click();
    });
    await waitForCondition(() => {
      expect(container.querySelector('button[aria-label="Edit AGENTS.md"]')).toBeTruthy();
    });
    await act(async () => {
      (container.querySelector('button[aria-label="Edit AGENTS.md"]') as HTMLButtonElement).click();
    });
    await waitForCondition(() => {
      expect((container.querySelector("textarea") as HTMLTextAreaElement | null)?.value).toBe(savedInstructions);
    });
    expect(saveInstructionsFileMock).not.toHaveBeenCalled();

    act(() => root.unmount());
  });

  it("busts cached SVG preview and markdown image URLs with contentHash after saving", async () => {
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

    // Wait for AGENTS.md to load and check embedded SVG image URL includes v=hash-svg-v1.
    await waitForCondition(() => {
      const img = container.querySelector("img");
      expect(img?.getAttribute("src")).toContain("path=assets%2Flogo.svg&raw=true");
      expect(img?.getAttribute("src")).toContain("v=hash-svg-v1");
    });

    // Select assets/logo.svg and confirm direct preview uses v=hash-svg-v1.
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

    // Switch to Edit mode, modify SVG text, and save.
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

    // Switch back to Preview mode and confirm the preview URL now carries v=hash-svg-v2.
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

    // Switch back to AGENTS.md and confirm embedded markdown preview also points to v=hash-svg-v2.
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
      expect(img?.getAttribute("src")).toContain("v=hash-svg-v2");
    });

    act(() => root.unmount());
  });
});
