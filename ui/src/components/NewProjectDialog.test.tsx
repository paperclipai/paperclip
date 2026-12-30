// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ApiError } from "@/api/api-error";
import { agentChatsApi } from "@/api/agentChats";
import { artifactsApi } from "@/api/artifacts";
import { issuesApi } from "@/api/issues";
import { projectsApi } from "@/api/projects";
import * as searchableSelect from "@/lib/searchable-select";
import { TooltipProvider } from "@/components/ui/tooltip";
import { NewProjectForm } from "./NewProjectDialog";

vi.mock("@/api/projects", () => ({
  projectsApi: {
    environmentOptions: vi.fn(),
    gitAuthorizationOptions: vi.fn(),
    repositoryOptions: vi.fn(),
    list: vi.fn(),
    listContextPage: vi.fn(),
    uploadDraftContextFile: vi.fn(),
    addContextLinks: vi.fn(),
    create: vi.fn(),
  },
}));
vi.mock("@/api/agentChats", () => ({
  agentChatsApi: {
    list: vi.fn(),
    listPicker: vi.fn(),
  },
}));
vi.mock("@/api/issues", () => ({
  issuesApi: { listCompact: vi.fn() },
}));
vi.mock("@/api/artifacts", () => ({
  artifactsApi: { list: vi.fn(), listPicker: vi.fn() },
}));
vi.mock("@/features/connections/ConnectionSetupFlow", () => ({ ConnectionSetupFlow: () => null }));

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

beforeEach(() => {
  vi.mocked(projectsApi.list).mockResolvedValue([]);
  vi.mocked(projectsApi.listContextPage).mockResolvedValue({
    items: [],
    hasMore: false,
    nextOffset: null,
  });
  vi.mocked(projectsApi.addContextLinks).mockResolvedValue([]);
  vi.mocked(agentChatsApi.list).mockResolvedValue([]);
  vi.mocked(agentChatsApi.listPicker).mockResolvedValue({ items: [], hasMore: false });
  vi.mocked(issuesApi.listCompact).mockResolvedValue([]);
  vi.mocked(artifactsApi.list).mockResolvedValue({ artifacts: [], nextCursor: null });
  vi.mocked(artifactsApi.listPicker).mockResolvedValue({ items: [], nextCursor: null });
});

afterEach(() => vi.clearAllMocks());

function renderForm(companyId = "company", onClose = vi.fn()) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  return {
    client,
    container,
    root,
    onClose,
    async mount() {
      await act(async () => {
        root.render(
          <QueryClientProvider client={client}>
            <TooltipProvider>
              <NewProjectForm companyId={companyId} onClose={onClose} />
            </TooltipProvider>
          </QueryClientProvider>,
        );
      });
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
    },
    async unmount() {
      await act(async () => root.unmount());
      container.remove();
      client.clear();
    },
  };
}

it.each([true, false])(
  "asks for private repository access only when the provider requires it: %s",
  async (requiresGitAuthorization) => {
    vi.mocked(projectsApi.environmentOptions).mockResolvedValue({
      groups: [
        {
          storageProviderPluginId: "storage",
          requiresGitAuthorization,
          environments: [{ id: "environment", name: "Managed" }],
        },
      ],
      defaultEnvironmentId: "environment",
      error: null,
    } as never);
    vi.mocked(projectsApi.repositoryOptions).mockResolvedValue({
      repositories: [
        { id: "1", fullName: "team/private", url: "https://github.com/team/private", private: true, connections: ["GitHub"] },
        { id: "2", fullName: "team/public", url: "https://github.com/team/public", private: false, connections: ["GitHub"] },
      ],
      connectionCount: 1,
      failedConnectionCount: 0,
    });
    vi.mocked(projectsApi.gitAuthorizationOptions).mockResolvedValue([
      { grantId: "grant", login: "octo", connectionName: "GitHub", repositoryIds: ["1"] },
    ]);
    vi.mocked(projectsApi.create).mockResolvedValue({ id: "project" } as never);

    const harness = renderForm();
    try {
      await harness.mount();

      const name = document.querySelector<HTMLInputElement>('input[aria-label="Project name"]')!;
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(name, "Source project");
        name.dispatchEvent(new Event("input", { bubbles: true }));
      });

      // Add suggested private repo (deterministic suggested list shows team/private)
      const suggestedBtn = [...document.querySelectorAll("button")].find(
        (btn) => btn.textContent?.includes("team/private"),
      )!;
      await act(async () => suggestedBtn.click());
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 0));
      });

      // Variation A refinement: no Default badge and no bottom subtext line on repo row
      expect(document.body.textContent).not.toContain("Default");
      expect(document.body.textContent).not.toContain("Uploaded file");

      const submitBtn = () =>
        [...document.querySelectorAll("button")].find((btn) => btn.textContent === "Create project")!;

      if (requiresGitAuthorization) {
        expect(document.body.textContent).toContain("until you revoke access");
        await vi.waitFor(async () => {
          await act(async () => {
            await new Promise((resolve) => setTimeout(resolve, 0));
          });
          expect(document.body.textContent).toContain("octo · GitHub");
          expect(submitBtn().disabled).toBe(false);
        });
        expect(document.querySelector('select[aria-label="GitHub account for project"]')).toBeNull();
      } else {
        expect(projectsApi.gitAuthorizationOptions).not.toHaveBeenCalled();
        expect(document.querySelector('select[aria-label="GitHub account for project"]')).toBeNull();
      }

      expect(submitBtn().disabled).toBe(false);
      await act(async () => submitBtn().click());

      expect(projectsApi.create).toHaveBeenCalledWith(
        "company",
        expect.objectContaining({
          name: "Source project",
          repositoryIds: ["1"],
          ...(requiresGitAuthorization ? { gitAuthorizationGrantId: "grant" } : {}),
        }),
      );
      if (!requiresGitAuthorization) {
        expect(vi.mocked(projectsApi.create).mock.calls[0]?.[1]).not.toHaveProperty("gitAuthorizationGrantId");
      }
      expect(harness.onClose).toHaveBeenCalledOnce();
    } finally {
      await harness.unmount();
    }
  },
);

it("submits description, uploaded file, and configured repo options in project create payload", async () => {
  vi.mocked(projectsApi.environmentOptions).mockResolvedValue({
    groups: [
      {
        storageProviderPluginId: "storage",
        requiresGitAuthorization: false,
        environments: [{ id: "env-1", name: "Cloud" }],
      },
    ],
    defaultEnvironmentId: "env-1",
    error: null,
  } as never);
  vi.mocked(projectsApi.repositoryOptions).mockResolvedValue({
    repositories: [
      { id: "10", fullName: "org/app", url: "https://github.com/org/app", private: false, connections: ["GitHub"] },
      { id: "11", fullName: "org/sdk", url: "https://github.com/org/sdk", private: false, connections: ["GitHub"] },
    ],
    connectionCount: 1,
    failedConnectionCount: 0,
  });
  vi.mocked(projectsApi.uploadDraftContextFile).mockResolvedValue({
    assetId: "11111111-1111-4111-8111-111111111111",
    originalFilename: "brief.md",
    contentType: "text/markdown",
    byteSize: 20,
    sha256: "a".repeat(64),
    contentPath: "/api/assets/11111111-1111-4111-8111-111111111111/content",
  });
  vi.mocked(projectsApi.create).mockResolvedValue({ id: "proj-1" } as never);

  const harness = renderForm();
  try {
    await harness.mount();

    const name = document.querySelector<HTMLInputElement>('input[aria-label="Project name"]')!;
    const desc = document.querySelector<HTMLTextAreaElement>("#new-project-description")!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(name, "API Performance");
      name.dispatchEvent(new Event("input", { bubbles: true }));
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(desc, "Cut p95 latency");
      desc.dispatchEvent(new Event("input", { bubbles: true }));
    });

    const firstSuggestedBtn = [...document.querySelectorAll("button")].find((b) =>
      b.textContent?.includes("org/app"),
    )!;
    await act(async () => firstSuggestedBtn.click());
    expect(document.body.textContent).not.toContain("Suggested");

    const addContextBtn = document.querySelector<HTMLButtonElement>('button[aria-label="Add context"]')!;
    await act(async () => {
      addContextBtn.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0 }));
      addContextBtn.click();
    });
    const addRepoItem = [...document.querySelectorAll('[role="menuitem"]')].find((el) =>
      el.textContent?.includes("Add repository"),
    ) as HTMLElement;
    await act(async () => {
      addRepoItem.click();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    const sdkOption = [...document.querySelectorAll('[role="option"]')].find((el) =>
      el.textContent?.includes("org/sdk"),
    ) as HTMLElement;
    await act(async () => sdkOption.click());
    expect(document.querySelector('input[aria-label="Search all repositories"]')).toBeNull();

    // Upload a file via the hidden file input
    const fileInput = document.querySelector<HTMLInputElement>('input[aria-label="Upload files"]')!;
    const file = new File(["# Brief"], "brief.md", { type: "text/markdown" });
    Object.defineProperty(fileInput, "files", { value: [file], configurable: true });
    await act(async () => {
      fileInput.dispatchEvent(new Event("change", { bubbles: true }));
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    expect(projectsApi.uploadDraftContextFile).toHaveBeenCalledWith("company", file, "brief.md");
    expect(document.body.textContent).toContain("brief.md");
    expect(document.body.textContent).not.toContain("Uploaded file");
    expect(document.body.textContent).not.toContain("Default");

    const submitBtn = [...document.querySelectorAll("button")].find((b) => b.textContent === "Create project")!;
    await act(async () => submitBtn.click());

    expect(projectsApi.create).toHaveBeenCalledWith(
      "company",
      expect.objectContaining({
        name: "API Performance",
        description: "Cut p95 latency",
        repositoryIds: ["10", "11"],
        defaultRepositoryId: "10",
        context: {
          fileUploads: [
            {
              assetId: "11111111-1111-4111-8111-111111111111",
              relativePath: "brief.md",
              title: "brief.md",
            },
          ],
        },
      }),
    );
  } finally {
    await harness.unmount();
  }
});

it("attaches large folders (>200 files) in bounded batches without blocking project creation", async () => {
  vi.mocked(projectsApi.environmentOptions).mockResolvedValue({
    groups: [
      {
        storageProviderPluginId: "storage",
        requiresGitAuthorization: false,
        environments: [{ id: "env-1", name: "Cloud" }],
      },
    ],
    defaultEnvironmentId: "env-1",
    error: null,
  } as never);
  vi.mocked(projectsApi.repositoryOptions).mockResolvedValue({
    repositories: [],
    connectionCount: 0,
    failedConnectionCount: 0,
  });
  let uploadSeq = 0;
  vi.mocked(projectsApi.uploadDraftContextFile).mockImplementation(async (_companyId, file) => {
    uploadSeq += 1;
    const hex = String(uploadSeq).padStart(12, "0");
    return {
      assetId: `11111111-1111-4111-8111-${hex}`,
      originalFilename: file.name,
      contentType: "text/plain",
      byteSize: 4,
      sha256: "b".repeat(64),
      contentPath: `/api/assets/11111111-1111-4111-8111-${hex}/content`,
    };
  });
  vi.mocked(projectsApi.create).mockResolvedValue({ id: "proj-large" } as never);

  const harness = renderForm();
  try {
    await harness.mount();

    const name = document.querySelector<HTMLInputElement>('input[aria-label="Project name"]')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(name, "Large Folder Project");
      name.dispatchEvent(new Event("input", { bubbles: true }));
    });

    const folderInput = document.querySelector<HTMLInputElement>('input[aria-label="Upload folder"]')!;
    const folderFiles = Array.from({ length: 205 }, (_, index) => {
      const file = new File(["data"], `file-${index + 1}.txt`, { type: "text/plain" });
      Object.defineProperty(file, "webkitRelativePath", {
        value: `big-folder/file-${index + 1}.txt`,
        configurable: true,
      });
      return file;
    });
    Object.defineProperty(folderInput, "files", { value: folderFiles, configurable: true });
    await act(async () => {
      folderInput.dispatchEvent(new Event("change", { bubbles: true }));
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    const submitBtn = [...document.querySelectorAll("button")].find((b) => b.textContent === "Create project")!;
    await act(async () => submitBtn.click());

    const createPayload = vi.mocked(projectsApi.create).mock.calls[0]?.[1] as {
      context?: { fileUploads?: unknown[] };
    };
    expect(createPayload.context?.fileUploads).toHaveLength(200);
    expect(projectsApi.addContextLinks).toHaveBeenCalledTimes(1);
    expect(projectsApi.addContextLinks).toHaveBeenCalledWith(
      "proj-large",
      expect.objectContaining({
        fileUploads: expect.arrayContaining([
          expect.objectContaining({ relativePath: "big-folder/file-201.txt" }),
          expect.objectContaining({ relativePath: "big-folder/file-205.txt" }),
        ]),
      }),
      "company",
    );
    const secondBatch = vi.mocked(projectsApi.addContextLinks).mock.calls[0]?.[1] as {
      fileUploads?: unknown[];
    };
    expect(secondBatch.fileUploads).toHaveLength(5);
  } finally {
    await harness.unmount();
  }
});

it("retains the created project and resumes unfinished batches after a follow-up batch failure", async () => {
  vi.mocked(projectsApi.environmentOptions).mockResolvedValue({
    groups: [
      {
        storageProviderPluginId: "storage",
        requiresGitAuthorization: false,
        environments: [{ id: "env-1", name: "Cloud" }],
      },
    ],
    defaultEnvironmentId: "env-1",
    error: null,
  } as never);
  vi.mocked(projectsApi.repositoryOptions).mockResolvedValue({
    repositories: [],
    connectionCount: 0,
    failedConnectionCount: 0,
  });
  let uploadSeq = 0;
  vi.mocked(projectsApi.uploadDraftContextFile).mockImplementation(async (_companyId, file) => {
    uploadSeq += 1;
    const hex = String(uploadSeq).padStart(12, "0");
    return {
      assetId: `22222222-2222-4222-8222-${hex}`,
      originalFilename: file.name,
      contentType: "text/plain",
      byteSize: 4,
      sha256: "c".repeat(64),
      contentPath: `/api/assets/22222222-2222-4222-8222-${hex}/content`,
    };
  });
  vi.mocked(projectsApi.create).mockResolvedValue({ id: "proj-resumed" } as never);
  vi.mocked(projectsApi.addContextLinks)
    .mockRejectedValueOnce(new ApiError("Uploaded file was rejected", 422, null))
    .mockResolvedValueOnce([]);

  const harness = renderForm();
  try {
    await harness.mount();

    const name = document.querySelector<HTMLInputElement>('input[aria-label="Project name"]')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(name, "Resume Project");
      name.dispatchEvent(new Event("input", { bubbles: true }));
    });

    const folderInput = document.querySelector<HTMLInputElement>('input[aria-label="Upload folder"]')!;
    const folderFiles = Array.from({ length: 200 }, (_, index) => {
      const file = new File(["data"], `item-${index + 1}.txt`, { type: "text/plain" });
      Object.defineProperty(file, "webkitRelativePath", {
        value: `resumable/item-${index + 1}.txt`,
        configurable: true,
      });
      return file;
    });
    Object.defineProperty(folderInput, "files", { value: folderFiles, configurable: true });
    await act(async () => {
      folderInput.dispatchEvent(new Event("change", { bubbles: true }));
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    // Add 2 extra single files that spill into batch 2 (one to keep, one permanently rejected that the user removes)
    const fileInput = document.querySelector<HTMLInputElement>('input[aria-label="Upload files"]')!;
    const keepFile = new File(["keep"], "keep.txt", { type: "text/plain" });
    const rejectedFile = new File(["bad"], "rejected.txt", { type: "text/plain" });
    Object.defineProperty(fileInput, "files", { value: [keepFile, rejectedFile], configurable: true });
    await act(async () => {
      fileInput.dispatchEvent(new Event("change", { bubbles: true }));
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    // First attempt: creates project + first 200 files, fails on batch 2
    const submitBtn = [...document.querySelectorAll("button")].find((b) => b.textContent === "Create project")!;
    await act(async () => {
      submitBtn.click();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    expect(projectsApi.create).toHaveBeenCalledTimes(1);
    expect(projectsApi.create).toHaveBeenCalledWith(
      "company",
      expect.objectContaining({
        idempotencyKey: expect.any(String),
      }),
    );
    expect(harness.onClose).not.toHaveBeenCalled();
    // Already-saved project fields and already-attached items must be locked
    expect(name.disabled).toBe(true);
    const addContextBtn = document.querySelector<HTMLButtonElement>('button[aria-label="Add context"]')!;
    expect(addContextBtn.disabled).toBe(true);
    const removeAttachedFolderBtn = document.querySelector<HTMLButtonElement>('button[aria-label="Remove resumable/"]')!;
    expect(removeAttachedFolderBtn.disabled).toBe(true);

    // Unattached/rejected items remain removable before retrying
    const removeRejectedBtn = document.querySelector<HTMLButtonElement>('button[aria-label="Remove rejected.txt"]')!;
    expect(removeRejectedBtn.disabled).toBe(false);
    await act(async () => removeRejectedBtn.click());
    expect(document.body.textContent).not.toContain("rejected.txt");

    // Retry resumes ONLY remaining unattached item (keep.txt) against proj-resumed without calling projectsApi.create again
    const retryBtn = [...document.querySelectorAll("button")].find((b) =>
      b.textContent?.includes("Retry remaining context"),
    )!;
    expect(retryBtn).toBeTruthy();
    await act(async () => {
      retryBtn.click();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    expect(projectsApi.create).toHaveBeenCalledTimes(1);
    expect(projectsApi.addContextLinks).toHaveBeenCalledTimes(2);
    const retryPayload = vi.mocked(projectsApi.addContextLinks).mock.calls[1]?.[1] as {
      fileUploads?: Array<{ title?: string }>;
    };
    expect(retryPayload.fileUploads?.map((f) => f.title)).toEqual(["keep.txt"]);
    expect(harness.onClose).toHaveBeenCalledTimes(1);
  } finally {
    await harness.unmount();
  }
});

it("keeps already-saved files visible and skips only unsaved files when clearing a partially attached folder", async () => {
  vi.mocked(projectsApi.environmentOptions).mockResolvedValue({
    groups: [],
    defaultEnvironmentId: null,
    error: null,
  } as never);
  vi.mocked(projectsApi.repositoryOptions).mockResolvedValue({
    repositories: [],
    connectionCount: 0,
    failedConnectionCount: 0,
  });
  let uploadSeq = 0;
  vi.mocked(projectsApi.uploadDraftContextFile).mockImplementation(async (_companyId, file) => {
    uploadSeq += 1;
    const hex = String(uploadSeq).padStart(12, "0");
    return {
      assetId: `33333333-3333-4333-8333-${hex}`,
      originalFilename: file.name,
      contentType: "text/plain",
      byteSize: 4,
      sha256: "d".repeat(64),
      contentPath: `/api/assets/33333333-3333-4333-8333-${hex}/content`,
    };
  });
  vi.mocked(projectsApi.create).mockResolvedValue({ id: "proj-partial-folder" } as never);
  vi.mocked(projectsApi.addContextLinks).mockRejectedValueOnce(
    new ApiError("Remaining 5 files rejected", 422, null),
  );

  const harness = renderForm();
  try {
    await harness.mount();

    const name = document.querySelector<HTMLInputElement>('input[aria-label="Project name"]')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(name, "Partial Folder Project");
      name.dispatchEvent(new Event("input", { bubbles: true }));
    });

    const folderInput = document.querySelector<HTMLInputElement>('input[aria-label="Upload folder"]')!;
    const folderFiles = Array.from({ length: 205 }, (_, index) => {
      const file = new File(["data"], `f-${index + 1}.txt`, { type: "text/plain" });
      Object.defineProperty(file, "webkitRelativePath", {
        value: `partial/f-${index + 1}.txt`,
        configurable: true,
      });
      return file;
    });
    Object.defineProperty(folderInput, "files", { value: folderFiles, configurable: true });
    await act(async () => {
      folderInput.dispatchEvent(new Event("change", { bubbles: true }));
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    // First attempt saves 200 files on create and fails on the 5 remaining files
    const submitBtn = [...document.querySelectorAll("button")].find((b) => b.textContent === "Create project")!;
    await act(async () => {
      submitBtn.click();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    const skipUnsavedBtn = document.querySelector<HTMLButtonElement>(
      'button[aria-label="Skip 5 unsaved files in partial/"]',
    )!;
    expect(skipUnsavedBtn).not.toBeNull();
    expect(skipUnsavedBtn.disabled).toBe(false);

    // Skipping unsaved files keeps the folder row visible (200 files stay attached) and disables removal
    await act(async () => skipUnsavedBtn.click());
    expect(document.body.textContent).toContain("partial/");
    const lockedFolderBtn = document.querySelector<HTMLButtonElement>('button[aria-label="Remove partial/"]')!;
    expect(lockedFolderBtn).not.toBeNull();
    expect(lockedFolderBtn.disabled).toBe(true);

    // Retrying finishes cleanly without re-sending the 5 skipped files or calling projectsApi.create again
    const retryBtn = [...document.querySelectorAll("button")].find((b) =>
      b.textContent?.includes("Retry remaining context"),
    )!;
    await act(async () => {
      retryBtn.click();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    expect(projectsApi.create).toHaveBeenCalledTimes(1);
    expect(projectsApi.addContextLinks).toHaveBeenCalledTimes(1);
    expect(harness.onClose).toHaveBeenCalledTimes(1);
  } finally {
    await harness.unmount();
  }
});

it("locks removal on lost-response context batches and reconciles saved items from the server on retry", async () => {
  vi.mocked(projectsApi.environmentOptions).mockResolvedValue({
    groups: [],
    defaultEnvironmentId: null,
    error: null,
  } as never);
  vi.mocked(projectsApi.repositoryOptions).mockResolvedValue({
    repositories: [],
    connectionCount: 0,
    failedConnectionCount: 0,
  });
  let uploadSeq = 0;
  vi.mocked(projectsApi.uploadDraftContextFile).mockImplementation(async (_companyId, file) => {
    uploadSeq += 1;
    const hex = String(uploadSeq).padStart(12, "0");
    return {
      assetId: `44444444-4444-4444-8444-${hex}`,
      originalFilename: file.name,
      contentType: "text/plain",
      byteSize: 4,
      sha256: "e".repeat(64),
      contentPath: `/api/assets/44444444-4444-4444-8444-${hex}/content`,
    };
  });
  vi.mocked(projectsApi.create).mockResolvedValue({ id: "proj-uncertain-batch" } as never);
  // Lost response (non-4xx network drop) after server actually committed batch 2
  vi.mocked(projectsApi.addContextLinks).mockRejectedValueOnce(new Error("Connection reset"));
  const extraAssetId = `44444444-4444-4444-8444-${String(201).padStart(12, "0")}`;
  vi.mocked(projectsApi.listContextPage).mockResolvedValueOnce({
    items: [
      {
        id: "ctx-saved-201",
        companyId: "company",
        projectId: "proj-uncertain-batch",
        kind: "file",
        title: "spillover.txt",
        assetId: extraAssetId,
        relativePath: "spillover.txt",
        contentType: "text/plain",
        byteSize: 4,
        contentPath: `/api/assets/${extraAssetId}/content`,
        issueId: null,
        issueIdentifier: null,
        issueScope: null,
        artifactSource: null,
        artifactSourceId: null,
        mediaKind: null,
        href: null,
        metadata: null,
        createdByUserId: null,
        createdByAgentId: null,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      },
    ],
    hasMore: false,
    nextOffset: null,
  });

  const harness = renderForm();
  try {
    await harness.mount();

    const name = document.querySelector<HTMLInputElement>('input[aria-label="Project name"]')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(name, "Uncertain Batch Project");
      name.dispatchEvent(new Event("input", { bubbles: true }));
    });

    const folderInput = document.querySelector<HTMLInputElement>('input[aria-label="Upload folder"]')!;
    const folderFiles = Array.from({ length: 200 }, (_, index) => {
      const file = new File(["data"], `base-${index + 1}.txt`, { type: "text/plain" });
      Object.defineProperty(file, "webkitRelativePath", {
        value: `base/base-${index + 1}.txt`,
        configurable: true,
      });
      return file;
    });
    Object.defineProperty(folderInput, "files", { value: folderFiles, configurable: true });
    await act(async () => {
      folderInput.dispatchEvent(new Event("change", { bubbles: true }));
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    const fileInput = document.querySelector<HTMLInputElement>('input[aria-label="Upload files"]')!;
    const spilloverFile = new File(["extra"], "spillover.txt", { type: "text/plain" });
    Object.defineProperty(fileInput, "files", { value: [spilloverFile], configurable: true });
    await act(async () => {
      fileInput.dispatchEvent(new Event("change", { bubbles: true }));
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    const submitBtn = [...document.querySelectorAll("button")].find((b) => b.textContent === "Create project")!;
    await act(async () => {
      submitBtn.click();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    // Spillover file had an uncertain (lost-response) batch failure, so removal MUST be locked
    const removeSpilloverBtn = document.querySelector<HTMLButtonElement>(
      'button[aria-label="Remove spillover.txt"]',
    )!;
    expect(removeSpilloverBtn).not.toBeNull();
    expect(removeSpilloverBtn.disabled).toBe(true);

    // Retrying reconciles from server via listContextPage, sees spillover.txt is already saved, and finishes without re-sending
    const retryBtn = [...document.querySelectorAll("button")].find((b) =>
      b.textContent?.includes("Retry remaining context"),
    )!;
    await act(async () => {
      retryBtn.click();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    expect(projectsApi.listContextPage).toHaveBeenCalledWith(
      "proj-uncertain-batch",
      { limit: 200, offset: 0 },
      "company",
    );
    expect(projectsApi.addContextLinks).toHaveBeenCalledTimes(1);
    expect(harness.onClose).toHaveBeenCalledTimes(1);
  } finally {
    await harness.unmount();
  }
});

it("bounds render and search work linearly for company-sized repository and project lists", async () => {
  const repoCount = 300;
  const projectCount = 240;
  const repositories = Array.from({ length: repoCount }, (_, index) => ({
    id: String(index + 1),
    fullName: `org/service-${String(index + 1).padStart(3, "0")}`,
    url: `https://github.com/org/service-${index + 1}`,
    private: index % 3 === 0,
    connections: ["GitHub"],
  }));
  const existingProjects = Array.from({ length: projectCount }, (_, index) => ({
    id: `proj-${index}`,
    companyId: "company",
    name: `Project ${index}`,
    updatedAt: new Date(Date.UTC(2026, 0, 1) + index * 60_000).toISOString(),
    workspaces: [
      {
        id: `ws-${index}`,
        metadata: { githubRepositoryId: String((index % repoCount) + 1) },
      },
    ],
  }));

  vi.mocked(projectsApi.environmentOptions).mockResolvedValue({
    groups: [
      {
        storageProviderPluginId: "storage",
        requiresGitAuthorization: false,
        environments: [{ id: "env-1", name: "Cloud" }],
      },
    ],
    defaultEnvironmentId: "env-1",
    error: null,
  } as never);
  vi.mocked(projectsApi.repositoryOptions).mockResolvedValue({
    repositories,
    connectionCount: 1,
    failedConnectionCount: 0,
  });
  vi.mocked(projectsApi.list).mockResolvedValue(existingProjects as never);

  const MAX_MATCH_WORK = repoCount * 4;
  let matchWorkCount = 0;
  const originalScoreRepo = searchableSelect.scorePreparedProjectRepository;
  const matchSpy = vi
    .spyOn(searchableSelect, "scorePreparedProjectRepository")
    .mockImplementation((prepared, query) => {
      matchWorkCount += 1;
      if (matchWorkCount > MAX_MATCH_WORK) {
        throw new Error(`Runaway repository match work: ${matchWorkCount} > ${MAX_MATCH_WORK}`);
      }
      return originalScoreRepo(prepared, query);
    });

  const harness = renderForm();
  try {
    await harness.mount();

    // Typing in Project name must not run repository matching work
    const nameInput = document.querySelector<HTMLInputElement>('input[aria-label="Project name"]')!;
    for (const value of ["A", "AB", "ABC", "ABCD", "ABCDE"]) {
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(nameInput, value);
        nameInput.dispatchEvent(new Event("input", { bubbles: true }));
      });
    }
    expect(matchWorkCount).toBe(0);

    // Deterministic suggested repos should surface the 3 most recently updated project repos
    expect(document.body.textContent).toContain("org/service-240");
    expect(document.body.textContent).toContain("org/service-239");
    expect(document.body.textContent).toContain("org/service-238");

    // Open repository search picker via "+ Add context" -> "Add repository"
    const addContextBtn = document.querySelector<HTMLButtonElement>('button[aria-label="Add context"]')!;
    await act(async () => {
      addContextBtn.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0 }));
      addContextBtn.click();
    });
    const addReposItem = [...document.querySelectorAll('[role="menuitem"]')].find((el) =>
      el.textContent?.includes("Add repository"),
    ) as HTMLElement;
    await act(async () => {
      addReposItem.click();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    // Initial DOM mount should be capped below the full 300-repo catalog with a Show more button
    const initialOptions = document.querySelectorAll('[role="option"]');
    expect(initialOptions.length).toBeLessThanOrEqual(60);
    expect(document.body.textContent).toContain("Show more");

    // Searching across 300 repos stays strictly O(N) per query change
    const searchInput = document.querySelector<HTMLInputElement>('input[aria-label="Search all repositories"]')!;
    for (const query of ["service-29", "service-299"]) {
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(searchInput, query);
        searchInput.dispatchEvent(new Event("input", { bubbles: true }));
      });
    }
    expect(matchWorkCount).toBeLessThanOrEqual(repoCount * 2);
    expect(document.body.textContent).toContain("org/service-299");
  } finally {
    matchSpy.mockRestore();
    await harness.unmount();
  }
});

it("bounds icon-picker filtering over the full shipped PROJECT_ICON_NAMES catalog", async () => {
  const sharedActual = await vi.importActual<typeof import("@paperclipai/shared")>("@paperclipai/shared");
  const iconCount = sharedActual.PROJECT_ICON_NAMES.length;
  expect(iconCount).toBeGreaterThan(20);

  vi.mocked(projectsApi.environmentOptions).mockResolvedValue({
    groups: [],
    defaultEnvironmentId: null,
    error: null,
  } as never);
  vi.mocked(projectsApi.repositoryOptions).mockResolvedValue({
    repositories: [],
    connectionCount: 0,
    failedConnectionCount: 0,
  });

  const harness = renderForm();
  try {
    await harness.mount();
    const trigger = document.querySelector<HTMLButtonElement>('button[aria-label="Change project icon and color"]')!;
    await act(async () => trigger.click());

    const searchInput = document.querySelector<HTMLInputElement>('input[aria-label="Search icons"]')!;
    expect(searchInput).toBeTruthy();

    const MAX_INCLUDES_CALLS = iconCount * 4;
    let includesCalls = 0;
    const origIncludes = String.prototype.includes;
    const includesSpy = vi.spyOn(String.prototype, "includes").mockImplementation(function (
      this: string,
      searchString: string,
      position?: number,
    ) {
      if (searchString === "roc" || searchString === "rocket") {
        includesCalls += 1;
        if (includesCalls > MAX_INCLUDES_CALLS) {
          throw new Error(`Runaway icon filter work: ${includesCalls} > ${MAX_INCLUDES_CALLS}`);
        }
      }
      return origIncludes.call(this, searchString, position);
    });

    try {
      for (const query of ["roc", "rocket"]) {
        await act(async () => {
          Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(searchInput, query);
          searchInput.dispatchEvent(new Event("input", { bubbles: true }));
        });
      }
      expect(includesCalls).toBeGreaterThan(0);
      expect(includesCalls).toBeLessThanOrEqual(iconCount * 2);
      expect(document.querySelector('button[aria-label="Select rocket icon"]')).toBeTruthy();
    } finally {
      includesSpy.mockRestore();
    }
  } finally {
    await harness.unmount();
  }
});

it("rotates idempotencyKey after a confirmed 4xx rejection and locks payload for uncertain create errors", async () => {
  vi.mocked(projectsApi.environmentOptions).mockResolvedValue({
    groups: [],
    defaultEnvironmentId: null,
    error: null,
  } as never);
  vi.mocked(projectsApi.repositoryOptions).mockResolvedValue({
    repositories: [],
    connectionCount: 0,
    failedConnectionCount: 0,
  });
  vi.mocked(projectsApi.uploadDraftContextFile).mockResolvedValue({
    assetId: "44444444-4444-4444-8444-444444444444",
    originalFilename: "spec.md",
    contentType: "text/markdown",
    byteSize: 12,
    sha256: "e".repeat(64),
    contentPath: "/api/assets/44444444-4444-4444-8444-444444444444/content",
  });
  vi.mocked(projectsApi.create)
    .mockRejectedValueOnce(new ApiError("Project name already taken", 422, { error: "Project name already taken" }))
    .mockRejectedValueOnce(new Error("Failed to fetch"))
    .mockResolvedValueOnce({ id: "proj-recovered" } as never);

  const harness = renderForm();
  try {
    await harness.mount();

    const name = document.querySelector<HTMLInputElement>('input[aria-label="Project name"]')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(name, "Duplicate Name");
      name.dispatchEvent(new Event("input", { bubbles: true }));
    });

    const fileInput = document.querySelector<HTMLInputElement>('input[aria-label="Upload files"]')!;
    const file = new File(["# Spec"], "spec.md", { type: "text/markdown" });
    Object.defineProperty(fileInput, "files", { value: [file], configurable: true });
    await act(async () => {
      fileInput.dispatchEvent(new Event("change", { bubbles: true }));
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    // 1. Confirmed 422 rejection: form remains editable and idempotencyKey rotates on edited retry
    const submitBtn = () =>
      [...document.querySelectorAll("button")].find(
        (b) => b.textContent === "Create project" || b.textContent === "Retry project creation",
      )!;

    await act(async () => {
      submitBtn().click();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(projectsApi.create).toHaveBeenCalledTimes(1);
    expect(name.disabled).toBe(false);
    expect(document.querySelector<HTMLButtonElement>('button[aria-label="Remove spec.md"]')!.disabled).toBe(false);
    const firstKey = (vi.mocked(projectsApi.create).mock.calls[0]?.[1] as { idempotencyKey?: string }).idempotencyKey;
    expect(firstKey).toBeTruthy();

    // Edit project name and retry -> hits uncertain network error ("Failed to fetch")
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(name, "Unique Name");
      name.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => {
      submitBtn().click();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(projectsApi.create).toHaveBeenCalledTimes(2);
    const secondPayload = vi.mocked(projectsApi.create).mock.calls[1]?.[1] as {
      idempotencyKey?: string;
      name?: string;
    };
    expect(secondPayload.name).toBe("Unique Name");
    expect(secondPayload.idempotencyKey).not.toBe(firstKey);

    // 2. Uncertain failure locks inputs & context removals so retry replays exact payload + key
    expect(name.disabled).toBe(true);
    expect(document.querySelector<HTMLButtonElement>('button[aria-label="Remove spec.md"]')!.disabled).toBe(true);
    expect(document.body.textContent).toContain("couldn't confirm whether the project was created");
    expect(submitBtn().textContent).toBe("Retry project creation");

    await act(async () => {
      submitBtn().click();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(projectsApi.create).toHaveBeenCalledTimes(3);
    const thirdPayload = vi.mocked(projectsApi.create).mock.calls[2]?.[1];
    expect(thirdPayload).toEqual(secondPayload);
    expect(harness.onClose).toHaveBeenCalledTimes(1);
  } finally {
    await harness.unmount();
  }
});

it("bounds concurrent single-file draft uploads and retries transient 429 rate-limit responses", async () => {
  vi.mocked(projectsApi.environmentOptions).mockResolvedValue({
    groups: [],
    defaultEnvironmentId: null,
    error: null,
  } as never);
  vi.mocked(projectsApi.repositoryOptions).mockResolvedValue({
    repositories: [],
    connectionCount: 0,
    failedConnectionCount: 0,
  });

  let inFlight = 0;
  let maxInFlight = 0;
  let uploadSeq = 0;
  let rateLimitedOnce = false;

  vi.mocked(projectsApi.uploadDraftContextFile).mockImplementation(async (_companyId, file) => {
    inFlight += 1;
    if (inFlight > maxInFlight) maxInFlight = inFlight;
    try {
      await new Promise((resolve) => setTimeout(resolve, 2));
      if (!rateLimitedOnce && file.name === "burst-3.txt") {
        rateLimitedOnce = true;
        throw new ApiError("Too many requests", 429, { error: "Too many requests" }, { retryAfterMs: 1 });
      }
      uploadSeq += 1;
      const hex = String(uploadSeq).padStart(12, "0");
      return {
        assetId: `55555555-5555-4555-8555-${hex}`,
        originalFilename: file.name,
        contentType: "text/plain",
        byteSize: 4,
        sha256: "f".repeat(64),
        contentPath: `/api/assets/55555555-5555-4555-8555-${hex}/content`,
      };
    } finally {
      inFlight -= 1;
    }
  });

  const harness = renderForm();
  try {
    await harness.mount();
    const fileInput = document.querySelector<HTMLInputElement>('input[aria-label="Upload files"]')!;
    const burstFiles = Array.from(
      { length: 20 },
      (_, index) => new File(["x"], `burst-${index + 1}.txt`, { type: "text/plain" }),
    );
    Object.defineProperty(fileInput, "files", { value: burstFiles, configurable: true });

    await act(async () => {
      fileInput.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await vi.waitFor(() => {
      expect(uploadSeq).toBe(20);
      expect(document.querySelector('[role="alert"]')).toBeNull();
    });

    expect(maxInFlight).toBeLessThanOrEqual(4);
    expect(rateLimitedOnce).toBe(true);
    expect(projectsApi.uploadDraftContextFile).toHaveBeenCalledTimes(21);
  } finally {
    await harness.unmount();
  }
});

it("closes the repository search popover on selection and hides Suggested repos once a repo is added", async () => {
  vi.mocked(projectsApi.environmentOptions).mockResolvedValue({
    groups: [
      {
        storageProviderPluginId: "storage",
        requiresGitAuthorization: true,
        environments: [{ id: "env-1", name: "Paperclip Compute" }],
      },
    ],
    defaultEnvironmentId: "env-1",
    error: null,
  } as never);
  vi.mocked(projectsApi.repositoryOptions).mockResolvedValue({
    repositories: [
      {
        id: "1",
        fullName: "paperclipai/paperclip-content",
        url: "https://github.com/paperclipai/paperclip-content",
        private: true,
        connections: ["Dotta's Github"],
      },
      {
        id: "2",
        fullName: "paperclipai/paperclip-docs",
        url: "https://github.com/paperclipai/paperclip-docs",
        private: false,
        connections: ["Dotta's Github"],
      },
    ],
    connectionCount: 1,
    failedConnectionCount: 0,
  });
  vi.mocked(projectsApi.gitAuthorizationOptions).mockResolvedValue([
    {
      grantId: "grant-1",
      login: "cryppadotta",
      connectionName: "Dotta's Github",
      repositoryIds: ["1"],
    },
  ]);

  const harness = renderForm();
  try {
    await harness.mount();

    expect(document.body.textContent).toContain("Suggested");
    expect(document.body.textContent).toContain("paperclipai/paperclip-docs");

    const addContextBtn = document.querySelector<HTMLButtonElement>('button[aria-label="Add context"]')!;
    await act(async () => {
      addContextBtn.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0 }));
      addContextBtn.click();
    });
    const addRepoItem = [...document.querySelectorAll('[role="menuitem"]')].find((el) =>
      el.textContent?.includes("Add repository"),
    ) as HTMLElement;
    await act(async () => {
      addRepoItem.click();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    const listbox = document.querySelector('[role="listbox"]');
    expect(listbox?.getAttribute("aria-multiselectable")).toBe("true");
    expect([...document.querySelectorAll("button")].some((b) => b.textContent?.startsWith("Done"))).toBe(false);

    const contentOption = [...document.querySelectorAll('[role="option"]')].find((el) =>
      el.textContent?.includes("paperclipai/paperclip-content"),
    ) as HTMLElement;
    await act(async () => {
      contentOption.click();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    expect(document.querySelector('input[aria-label="Search all repositories"]')).toBeNull();
    expect(document.body.textContent).toContain("paperclipai/paperclip-content");
    expect(document.body.textContent).not.toContain("Suggested");
    expect(document.body.textContent).not.toContain("paperclipai/paperclip-docs");

    const removeBtn = document.querySelector<HTMLButtonElement>(
      'button[aria-label="Remove paperclipai/paperclip-content"]',
    )!;
    await act(async () => removeBtn.click());
    expect(document.body.textContent).toContain("Suggested");
    expect(document.body.textContent).toContain("paperclipai/paperclip-docs");
  } finally {
    await harness.unmount();
  }
});

it("refreshes repositories through to GitHub when clicking the refresh button in the repo picker", async () => {
  vi.mocked(projectsApi.environmentOptions).mockResolvedValue({
    groups: [
      {
        storageProviderPluginId: "storage",
        requiresGitAuthorization: false,
        environments: [{ id: "env-1", name: "Paperclip Compute" }],
      },
    ],
    defaultEnvironmentId: "env-1",
    error: null,
  } as never);
  vi.mocked(projectsApi.repositoryOptions)
    .mockResolvedValueOnce({
      repositories: [
        {
          id: "1",
          fullName: "cryppadotta/existing",
          url: "https://github.com/cryppadotta/existing",
          private: true,
          connections: ["Cryppadotta GitHub"],
        },
      ],
      connectionCount: 1,
      failedConnectionCount: 0,
    })
    .mockResolvedValueOnce({
      repositories: [
        {
          id: "1",
          fullName: "cryppadotta/existing",
          url: "https://github.com/cryppadotta/existing",
          private: true,
          connections: ["Cryppadotta GitHub"],
        },
        {
          id: "2",
          fullName: "cryppadotta/paperclip-ceo",
          url: "https://github.com/cryppadotta/paperclip-ceo",
          private: true,
          connections: ["Cryppadotta GitHub"],
        },
      ],
      connectionCount: 1,
      failedConnectionCount: 0,
    });

  const harness = renderForm();
  try {
    await harness.mount();

    const addContextBtn = document.querySelector<HTMLButtonElement>('button[aria-label="Add context"]')!;
    await act(async () => {
      addContextBtn.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0 }));
      addContextBtn.click();
    });
    const addRepoItem = [...document.querySelectorAll('[role="menuitem"]')].find((el) =>
      el.textContent?.includes("Add repository"),
    ) as HTMLElement;
    await act(async () => {
      addRepoItem.click();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    const searchInput = document.querySelector<HTMLInputElement>('input[aria-label="Search all repositories"]')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(searchInput, "paperclip-ceo");
      searchInput.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(document.body.textContent).toContain("No repositories match");

    const refreshBtn = document.querySelector<HTMLButtonElement>('button[aria-label="Refresh repositories"]')!;
    await act(async () => {
      refreshBtn.click();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    expect(projectsApi.repositoryOptions).toHaveBeenLastCalledWith("company", { refresh: true });
    await vi.waitFor(() => {
      expect(document.body.textContent).toContain("cryppadotta/paperclip-ceo");
    });
  } finally {
    await harness.unmount();
  }
});

it("filters and ranks repository search results accurately for partial and owner/repo queries", async () => {
  vi.mocked(projectsApi.environmentOptions).mockResolvedValue({
    groups: [
      {
        storageProviderPluginId: "storage",
        requiresGitAuthorization: false,
        environments: [{ id: "env-1", name: "Paperclip Compute" }],
      },
    ],
    defaultEnvironmentId: "env-1",
    error: null,
  } as never);
  vi.mocked(projectsApi.repositoryOptions).mockResolvedValue({
    repositories: [
      {
        id: "1",
        fullName: "acme/my-paperclip-app",
        url: "https://github.com/acme/my-paperclip-app",
        private: false,
        connections: ["Acme GitHub"],
      },
      {
        id: "2",
        fullName: "cryppadotta/paperclip-ceo",
        url: "https://github.com/cryppadotta/paperclip-ceo",
        private: true,
        connections: ["Cryppadotta GitHub"],
      },
      {
        id: "3",
        fullName: "other/unrelated",
        url: "https://github.com/other/unrelated",
        private: false,
        connections: ["Paperclip GitHub"],
      },
      {
        id: "4",
        fullName: "paperclipai/.github",
        url: "https://github.com/paperclipai/.github",
        private: false,
        connections: ["Paperclip GitHub"],
      },
      {
        id: "5",
        fullName: "paperclipai/agent-plugins",
        url: "https://github.com/paperclipai/agent-plugins",
        private: false,
        connections: ["Paperclip GitHub"],
      },
      {
        id: "6",
        fullName: "paperclipai/agentcompanies.io",
        url: "https://github.com/paperclipai/agentcompanies.io",
        private: false,
        connections: ["Paperclip GitHub"],
      },
      {
        id: "7",
        fullName: "paperclipai/aixiv",
        url: "https://github.com/paperclipai/aixiv",
        private: false,
        connections: ["Paperclip GitHub"],
      },
      {
        id: "8",
        fullName: "paperclipai/my-paperclip",
        url: "https://github.com/paperclipai/my-paperclip",
        private: false,
        connections: ["Paperclip GitHub"],
      },
      {
        id: "9",
        fullName: "paperclipai/paperclip",
        url: "https://github.com/paperclipai/paperclip",
        private: false,
        connections: ["Paperclip GitHub"],
      },
      {
        id: "10",
        fullName: "paperclipai/paperclip-content",
        url: "https://github.com/paperclipai/paperclip-content",
        private: false,
        connections: ["Paperclip GitHub"],
      },
      {
        id: "11",
        fullName: "paperclipai/paperclip-docs",
        url: "https://github.com/paperclipai/paperclip-docs",
        private: false,
        connections: ["Paperclip GitHub"],
      },
    ],
    connectionCount: 2,
    failedConnectionCount: 0,
  });

  const harness = renderForm();
  try {
    await harness.mount();

    const addContextBtn = document.querySelector<HTMLButtonElement>('button[aria-label="Add context"]')!;
    await act(async () => {
      addContextBtn.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0 }));
      addContextBtn.click();
    });
    const addRepoItem = [...document.querySelectorAll('[role="menuitem"]')].find((el) =>
      el.textContent?.includes("Add repository"),
    ) as HTMLElement;
    await act(async () => {
      addRepoItem.click();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    const searchInput = document.querySelector<HTMLInputElement>('input[aria-label="Search all repositories"]')!;
    const readOptionNames = () =>
      [...document.querySelectorAll<HTMLElement>('[role="option"]')].map(
        (el) => el.querySelector(".font-medium")?.textContent ?? "",
      );

    // 1. Partial query "paperclip": exact repo match first, then repo prefixes, then repo substrings, then owner/connection matches.
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(searchInput, "paperclip");
      searchInput.dispatchEvent(new Event("input", { bubbles: true }));
    });
    const partialNames = readOptionNames();
    expect(partialNames[0]).toBe("paperclipai/paperclip");
    expect(partialNames.slice(1, 4)).toEqual([
      "cryppadotta/paperclip-ceo",
      "paperclipai/paperclip-docs",
      "paperclipai/paperclip-content",
    ]);
    expect(partialNames.indexOf("acme/my-paperclip-app")).toBeGreaterThan(3);
    expect(partialNames.indexOf("acme/my-paperclip-app")).toBeLessThan(partialNames.indexOf("paperclipai/.github"));
    expect(partialNames.indexOf("paperclipai/my-paperclip")).toBeLessThan(partialNames.indexOf("paperclipai/.github"));
    expect(partialNames.indexOf("paperclipai/.github")).toBeLessThan(partialNames.indexOf("other/unrelated"));

    // 2. Full owner/repo query "paperclipai/paperclip": excludes non-matching repos in the same org and surfaces exact match first.
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(
        searchInput,
        "paperclipai/paperclip",
      );
      searchInput.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(readOptionNames()).toEqual([
      "paperclipai/paperclip",
      "paperclipai/paperclip-docs",
      "paperclipai/paperclip-content",
      "paperclipai/my-paperclip",
    ]);
  } finally {
    await harness.unmount();
  }
});
