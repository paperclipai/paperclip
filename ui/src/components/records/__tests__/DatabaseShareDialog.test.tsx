// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  CompanyRecord,
  CompanyRecordDetail,
  RecordColumn,
  RecordDatabase,
  RecordDatabasePermissionsResponse,
  RecordHydratedAttachment,
} from "@paperclipai/shared";
import { ToastProvider } from "@/context/ToastContext";
import { MemoryRouter } from "@/lib/router";
import { DatabaseShareDialog } from "../DatabaseShareDialog";
import { RecordDetailContent } from "../RecordDetailContent";
import { RecordFilesCell } from "../RecordFilesCell";
import { RecordTableView } from "../RecordTableView";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

const mockRecordsApi = vi.hoisted(() => ({
  getPermissions: vi.fn(),
  putPermissions: vi.fn(),
}));

const mockAccessApi = vi.hoisted(() => ({
  listUserDirectory: vi.fn(),
}));

const mockAgentsApi = vi.hoisted(() => ({
  list: vi.fn(),
}));

vi.mock("@/api/records", () => ({
  recordsApi: mockRecordsApi,
}));

vi.mock("@/api/access", () => ({
  accessApi: mockAccessApi,
}));

vi.mock("@/api/agents", () => ({
  agentsApi: mockAgentsApi,
}));

vi.mock("@/components/MarkdownBody", () => ({
  MarkdownBody: ({ children }: { children: string }) => (
    <div data-testid="markdown-body">{children}</div>
  ),
}));

describe("DatabaseShareDialog & database permission UI states", () => {
  let container: HTMLDivElement;
  let root: Root;

  const sampleDatabase: RecordDatabase = {
    id: "db-candidates",
    companyId: "company-1",
    path: "hiring/candidates",
    name: "Candidates",
    singularName: "candidate",
    description: "Recruiting pipeline",
    icon: null,
    instructions: null,
    useTitleInNaturalKey: false,
    naturalKeyColumnIds: [],
    accessMode: "restricted",
    schemaVersion: 1,
    createdByUserId: "user-owner",
    createdByAgentId: null,
    archivedAt: null,
    createdAt: "2026-12-10T00:00:00.000Z",
    updatedAt: "2026-12-10T00:00:00.000Z",
    effectivePermissions: {
      read: true,
      create: true,
      update: true,
      delete: true,
      manage_schema: true,
    },
  };

  async function flushAsync() {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }

  async function renderWithProviders(ui: React.ReactNode) {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <ToastProvider>
            <MemoryRouter initialEntries={["/records/hiring/candidates"]}>
              {ui}
            </MemoryRouter>
          </ToastProvider>
        </QueryClientProvider>,
      );
    });
    await flushAsync();
  }

  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    vi.clearAllMocks();

    mockAccessApi.listUserDirectory.mockResolvedValue({
      users: [
        {
          principalId: "user-owner",
          status: "active",
          user: {
            id: "user-owner",
            name: "Riley Board",
            email: "riley@paperclip.local",
            image: null,
          },
        },
        {
          principalId: "user-morgan",
          status: "active",
          user: {
            id: "user-morgan",
            name: "Morgan Patel",
            email: "morgan@paperclip.local",
            image: null,
          },
        },
      ],
    });

    mockAgentsApi.list.mockResolvedValue([
      {
        id: "agent-codex",
        companyId: "company-1",
        name: "CodexCoder",
        permissions: {},
      },
    ]);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
  });

  it("renders private database members, updates access level, and revokes access", async () => {
    const permissionsPayload: RecordDatabasePermissionsResponse = {
      databaseId: "db-candidates",
      accessMode: "restricted",
      permissions: [
        {
          id: "perm-1",
          companyId: "company-1",
          databaseId: "db-candidates",
          principalType: "user",
          principalId: "user-morgan",
          canRead: true,
          canCreate: true,
          canUpdate: true,
          canDelete: true,
          canManageSchema: false,
          createdAt: "2026-12-10T00:00:00.000Z",
          updatedAt: "2026-12-10T00:00:00.000Z",
        },
      ],
      effectivePermissions: {
        read: true,
        create: true,
        update: true,
        delete: true,
        manage_schema: true,
      },
    };
    mockRecordsApi.getPermissions.mockResolvedValue(permissionsPayload);
    mockRecordsApi.putPermissions.mockResolvedValue({
      ...permissionsPayload,
      permissions: [],
    });

    await renderWithProviders(
      <DatabaseShareDialog
        companyId="company-1"
        database={sampleDatabase}
        open
        onOpenChange={() => {}}
      />,
    );

    expect(document.body.textContent).toContain("Share Candidates");
    expect(document.body.textContent).toContain("Riley Board");
    expect(document.body.textContent).toContain("Owner");
    expect(document.body.textContent).toContain("Morgan Patel");

    const levelSelect = document.body.querySelector(
      'select[aria-label="Access level for Morgan Patel"]',
    ) as HTMLSelectElement;
    expect(levelSelect).not.toBeNull();
    expect(levelSelect.value).toBe("edit");

    await act(async () => {
      levelSelect.value = "view";
      levelSelect.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await flushAsync();

    expect(mockRecordsApi.putPermissions).toHaveBeenCalledWith(
      "company-1",
      "db-candidates",
      {
        accessMode: "restricted",
        permissions: [
          {
            principalType: "user",
            principalId: "user-morgan",
            canRead: true,
            canCreate: false,
            canUpdate: false,
            canDelete: false,
            canManageSchema: false,
          },
        ],
      },
    );

    const removeBtn = document.body.querySelector(
      'button[aria-label="Remove Morgan Patel"]',
    ) as HTMLButtonElement;
    expect(removeBtn).not.toBeNull();
    await act(async () => {
      removeBtn.click();
    });
    await flushAsync();

    expect(mockRecordsApi.putPermissions).toHaveBeenLastCalledWith(
      "company-1",
      "db-candidates",
      {
        accessMode: "restricted",
        permissions: [],
      },
    );
  });

  it("enforces view-only cells and renders redacted cross-database private relation chips", async () => {
    const columns: RecordColumn[] = [
      {
        id: "col-stage",
        companyId: "company-1",
        databaseId: "db-candidates",
        key: "stage",
        name: "Stage",
        description: null,
        kind: "text",
        config: {},
        required: false,
        position: 0,
        relationTargetDatabaseId: null,
        pairedColumnId: null,
        isCanonicalEdgeOwner: false,
        archivedAt: null,
        createdAt: "2026-12-10T00:00:00.000Z",
        updatedAt: "2026-12-10T00:00:00.000Z",
      },
      {
        id: "col-secret-contract",
        companyId: "company-1",
        databaseId: "db-candidates",
        key: "contract",
        name: "Contract",
        description: null,
        kind: "relation",
        config: { cardinality: "one" },
        required: false,
        position: 1,
        relationTargetDatabaseId: "db-contracts",
        pairedColumnId: "col-rev",
        isCanonicalEdgeOwner: true,
        archivedAt: null,
        createdAt: "2026-12-10T00:00:00.000Z",
        updatedAt: "2026-12-10T00:00:00.000Z",
      },
    ];

    const record: CompanyRecordDetail = {
      id: "rec-1",
      companyId: "company-1",
      databaseId: "db-candidates",
      databasePath: "hiring/candidates",
      title: "Elena Vasquez",
      properties: {
        stage: "Onsite",
        contract: {
          id: "rec-secret-1",
          recordKey: null,
          title: "Private record",
          databaseId: "db-contracts",
          redacted: true,
        },
      },
      rawValues: { "col-stage": "Onsite" },
      relationsByColumnId: {
        "col-secret-contract": [
          {
            id: "rec-secret-1",
            recordKey: null,
            title: "Private record",
            databaseId: "db-contracts",
            redacted: true,
          },
        ],
      },
      recordKey: "elena-vasquez",
      naturalKeyHash: null,
      documentId: null,
      hasBody: false,
      body: "# Candidate notes\n\nStrong distributed systems depth.",
      document: null,
      linkedIssues: [],
      externalRef: null,
      generation: 1,
      position: 0,
      createdByUserId: "user-owner",
      createdByAgentId: null,
      updatedByUserId: "user-owner",
      updatedByAgentId: null,
      archivedAt: null,
      createdAt: "2026-12-10T00:00:00.000Z",
      updatedAt: "2026-12-10T00:00:00.000Z",
      databaseAccessMode: "restricted",
      effectivePermissions: {
        read: true,
        create: false,
        update: false,
        delete: false,
        manage_schema: false,
      },
    };

    await renderWithProviders(
      <div>
        <RecordTableView
          records={[record]}
          columns={columns}
          readOnly
          onOpenRecord={() => {}}
          onUpdateProperty={() => {}}
        />
        <RecordDetailContent
          mode="page"
          companyId="company-1"
          record={record}
          columns={columns}
          onUpdateTitle={() => {}}
          onUpdateProperty={() => {}}
          onLinkRelation={() => {}}
          onUnlinkRelation={() => {}}
          onLinkTask={() => {}}
          onUnlinkTask={() => {}}
          onSaveDocumentBody={() => {}}
          onToggleArchive={() => {}}
        />
      </div>,
    );

    // Table edit button is disabled in readOnly mode
    const cellBtn = container.querySelector(
      'button[aria-label="Edit Stage for Elena Vasquez"]',
    ) as HTMLButtonElement;
    expect(cellBtn).not.toBeNull();
    expect(cellBtn.disabled).toBe(true);

    // Redacted relation renders as non-clickable "Private record" without /records/item/rec-secret-1 link
    expect(container.textContent).toContain("Private record");
    expect(container.querySelector('a[href*="/records/item/rec-secret-1"]')).toBeNull();

    // RecordDetailContent shows "Private database" badge and hides Archive/Edit notes buttons for view-only viewer
    expect(container.textContent).toContain("Private database");
    expect(container.querySelector('button[aria-label="Record actions"]')).toBeNull();
    expect(container.querySelector('button[aria-label="Edit notes"]')).toBeNull();
  });
});

const FILES_COLUMN: RecordColumn = {
  id: "col-media",
  companyId: "comp-1",
  databaseId: "db-1",
  key: "media",
  name: "Media",
  description: null,
  kind: "files",
  config: { multiple: true },
  required: false,
  position: 0,
  relationTargetDatabaseId: null,
  pairedColumnId: null,
  isCanonicalEdgeOwner: false,
  archivedAt: null,
  createdAt: "2026-12-10T00:00:00.000Z",
  updatedAt: "2026-12-10T00:00:00.000Z",
};

const SAMPLE_ATTACHMENTS: RecordHydratedAttachment[] = [
  {
    id: "att-1",
    assetId: "11111111-1111-4111-8111-111111111101",
    columnId: "col-media",
    filename: "hero-diagram.png",
    contentType: "image/png",
    byteSize: 128 * 1024,
    mediaKind: "image",
    contentPath: "/api/assets/11111111-1111-4111-8111-111111111101/content",
    createdAt: "2026-12-10T00:00:00.000Z",
  },
  {
    id: "att-2",
    assetId: "11111111-1111-4111-8111-111111111102",
    columnId: "col-media",
    filename: "walkthrough.mp4",
    contentType: "video/mp4",
    byteSize: 1536 * 1024,
    mediaKind: "video",
    contentPath: "/api/assets/11111111-1111-4111-8111-111111111102/content",
    createdAt: "2026-12-10T00:00:00.000Z",
  },
];

function buildSampleFilesRecord(attachments: RecordHydratedAttachment[]): CompanyRecord {
  return {
    id: "rec-1",
    companyId: "comp-1",
    databaseId: "db-1",
    databasePath: "aeo/blog-posts",
    title: "Autonomous Control Plane",
    properties: { media: attachments },
    rawValues: { "col-media": attachments.map((a) => a.assetId) },
    relationsByColumnId: {},
    attachmentsByColumnId: { "col-media": attachments },
    recordKey: "autonomous-control-plane",
    naturalKeyHash: null,
    documentId: null,
    hasBody: false,
    externalRef: null,
    generation: 1,
    position: 0,
    createdByUserId: "user-1",
    createdByAgentId: null,
    updatedByUserId: "user-1",
    updatedByAgentId: null,
    archivedAt: null,
    createdAt: "2026-12-10T00:00:00.000Z",
    updatedAt: "2026-12-10T00:00:00.000Z",
  };
}

describe("RecordFilesCell", () => {
  let container: HTMLDivElement;
  let root: Root | null = null;

  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
  });

  afterEach(async () => {
    if (root) {
      await act(async () => {
        root?.unmount();
      });
      root = null;
    }
    container.remove();
  });

  it("renders image and video chips, opens the preview dialog, and triggers upload and removal callbacks", async () => {
    const onUpload = vi.fn();
    const onRemove = vi.fn();
    const record = buildSampleFilesRecord(SAMPLE_ATTACHMENTS);
    root = createRoot(container);

    await act(async () => {
      root!.render(
        <RecordFilesCell
          record={record}
          column={FILES_COLUMN}
          variant="detail"
          onUploadFiles={onUpload}
          onRemoveAttachment={onRemove}
        />,
      );
    });

    expect(container.textContent).toContain("hero-diagram.png");
    expect(container.textContent).toContain("128 KB");
    expect(container.textContent).toContain("walkthrough.mp4");
    expect(container.textContent).toContain("1.5 MB");

    const previewBtn = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Preview walkthrough.mp4"]',
    );
    expect(previewBtn).not.toBeNull();
    await act(async () => {
      previewBtn!.click();
    });

    const videoPlayer = document.body.querySelector<HTMLVideoElement>(
      'video[aria-label="Video player for walkthrough.mp4"]',
    );
    expect(videoPlayer).not.toBeNull();

    const removeBtn = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Remove hero-diagram.png"]',
    );
    expect(removeBtn).not.toBeNull();
    await act(async () => {
      removeBtn!.click();
    });
    expect(onRemove).toHaveBeenCalledWith(
      record,
      "media",
      "11111111-1111-4111-8111-111111111101",
    );

    const input = container.querySelector<HTMLInputElement>(
      'input[aria-label="Upload files to Media for Autonomous Control Plane"]',
    );
    expect(input).not.toBeNull();
    const file = new File(["pdf-bytes"], "spec.pdf", { type: "application/pdf" });
    Object.defineProperty(input!, "files", {
      value: [file],
      configurable: true,
    });
    await act(async () => {
      input!.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(onUpload).toHaveBeenCalledWith(record, "media", [file]);
  });
});
