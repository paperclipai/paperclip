import { act } from "react";
import { vi } from "vitest";
import type { Agent, AgentInstructionsBundle } from "@paperclipai/shared";

export const instructionsBundleMock = vi.fn();
export const instructionsFileMock = vi.fn();
export const instructionCandidatesMock = vi.fn();
export const saveInstructionsFileMock = vi.fn();
export const updateInstructionsBundleMock = vi.fn();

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

export const uploadImageMock = vi.fn();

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

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

export function makeBundle(entryFile: string, filePaths: string[]): AgentInstructionsBundle {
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

export function makeFileDetail(filePath: string, content: string, isEntryFile: boolean) {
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

export const agent = {
  id: "agent-1",
  companyId: "company-1",
  name: "Mayer",
  urlKey: "mayer",
  adapterType: "claude_local",
  adapterConfig: { instructionsEntryFile: "AGENTS.md" },
} as unknown as Agent;

export async function waitForCondition(assertion: () => void, timeoutMs = 2000) {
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
