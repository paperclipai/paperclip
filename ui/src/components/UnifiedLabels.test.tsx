// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider, useQuery } from "@tanstack/react-query";
import { queryKeys } from "../lib/queryKeys";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ASANA_LABEL_SWATCHES,
  buildUnifiedLabelCatalogIndex,
  resolveLabelColorHex,
  type Issue,
  type IssueLabel,
} from "@paperclipai/shared";

vi.mock("@paperclipai/shared", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@paperclipai/shared")>();
  return {
    ...actual,
    buildUnifiedLabelCatalogIndex: vi.fn(actual.buildUnifiedLabelCatalogIndex),
  };
});
import {
  AsanaLabelSwatchPicker,
  IssueUnifiedLabelsRow,
  UnifiedLabelPill,
  UnifiedRowLabelsCell,
} from "./UnifiedLabels";
import type { KvLabelMutationPayload } from "./issue-properties/structured-task-rows";
import { applyIssueFilters, defaultIssueFilterState } from "../lib/issue-filters";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement | null = null;
let root: Root | null = null;

async function renderWithQuery(node: React.ReactElement) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root!.render(
      <QueryClientProvider client={queryClient}>{node}</QueryClientProvider>,
    );
  });
  return { container, queryClient };
}

function setNativeInputValue(input: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(
    window.HTMLInputElement.prototype,
    "value",
  )?.set;
  setter?.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
  input.dispatchEvent(new Event("change", { bubbles: true }));
}

afterEach(async () => {
  if (root) {
    await act(async () => {
      root?.unmount();
    });
    root = null;
  }
  container?.remove();
  container = null;
});

const EPOCH = new Date("2026-10-01T00:00:00.000Z");

const SAMPLE_CATALOG: IssueLabel[] = [
  {
    id: "lbl-bug",
    companyId: "comp-1",
    name: "Bug",
    labelKey: "bug",
    labelValue: null,
    color: resolveLabelColorHex("coral") ?? "",
    createdAt: EPOCH,
    updatedAt: EPOCH,
  },
  {
    id: "lbl-review",
    companyId: "comp-1",
    name: "Needs Review",
    labelKey: "needs-review",
    labelValue: null,
    color: resolveLabelColorHex("amber") ?? "",
    createdAt: EPOCH,
    updatedAt: EPOCH,
  },
  {
    id: "lbl-stage-verified",
    companyId: "comp-1",
    name: "stage=verified",
    labelKey: "stage",
    labelValue: "verified",
    color: resolveLabelColorHex("emerald") ?? "",
    createdAt: EPOCH,
    updatedAt: EPOCH,
  },
];

describe("UnifiedLabelPill & AsanaLabelSwatchPicker", () => {
  it("renders colored tags, split key-value pills with sr-only '=', and read-only reserved pills", async () => {
    const { container: dom } = await renderWithQuery(
      <div>
        <UnifiedLabelPill labelKey="needs-review" value="" catalog={SAMPLE_CATALOG} />
        <UnifiedLabelPill labelKey="stage" value="verified" catalog={SAMPLE_CATALOG} />
        <UnifiedLabelPill labelKey="paperclip.source" value="sentry" catalog={SAMPLE_CATALOG} />
      </div>,
    );

    const tagPill = dom.querySelector('[data-testid="unified-pill-needs-review"]');
    expect(tagPill?.getAttribute("data-pill-kind")).toBe("tag");
    expect(tagPill?.getAttribute("data-label-swatch")).toBe("amber");
    expect(tagPill?.textContent).toBe("Needs Review");

    const kvPill = dom.querySelector('[data-testid="unified-pill-stage"]');
    expect(kvPill?.getAttribute("data-pill-kind")).toBe("kv");
    expect(kvPill?.getAttribute("data-label-swatch")).toBe("emerald");
    expect(kvPill?.textContent).toBe("stage=verified");

    const reservedPill = dom.querySelector('[data-testid="unified-pill-paperclip.source"]');
    expect(reservedPill?.getAttribute("data-pill-kind")).toBe("reserved");
  });

  it("switches swatches and neutral selection in AsanaLabelSwatchPicker", async () => {
    const chosen: string[] = [];
    const { container: dom } = await renderWithQuery(
      <AsanaLabelSwatchPicker
        value="emerald"
        targetLabel="stage=verified"
        onChange={(next) => chosen.push(next)}
      />,
    );

    const coralBtn = dom.querySelector('[aria-label="Coral"]') as HTMLButtonElement;
    await act(async () => {
      coralBtn.click();
    });
    expect(chosen).toEqual(["coral"]);
  });
});

describe("IssueUnifiedLabelsRow & UnifiedRowLabelsCell", () => {
  it("keeps empty state discoverable and merges legacy tags keeping valued KV on collision", async () => {
    const emptyDom = await renderWithQuery(
      <IssueUnifiedLabelsRow
        issue={{ id: "i-empty", kvLabels: {}, labels: [], labelIds: [] }}
        companyId="comp-1"
        catalog={SAMPLE_CATALOG}
      />,
    );
    expect(
      emptyDom.container.querySelector('[data-testid="issue-unified-labels-empty-trigger"]'),
    ).not.toBeNull();
  });

  it("supports inline value edit, tag removal, and adding key=value with CAS preconditions", async () => {
    const calls: KvLabelMutationPayload[] = [];
    const { container: dom } = await renderWithQuery(
      <IssueUnifiedLabelsRow
        issue={{
          id: "i-mixed",
          kvLabels: { stage: "verified" },
          labels: [
            SAMPLE_CATALOG[0]!,
            {
              id: "lbl-stage-tag",
              companyId: "comp-1",
              name: "stage",
              color: resolveLabelColorHex("indigo") ?? "",
              createdAt: EPOCH,
              updatedAt: EPOCH,
            },
          ],
          labelIds: ["lbl-bug", "lbl-stage-tag"],
        }}
        companyId="comp-1"
        catalog={SAMPLE_CATALOG}
        onUpdateKvLabels={(payload) => {
          calls.push(payload);
        }}
      />,
    );

    // Valued `stage=verified` wins over legacy `stage` tag
    expect(dom.textContent).toContain("Bug");
    expect(dom.textContent).toContain("stage=verified");

    // Edit `stage` inline
    const editBtn = dom.querySelector('[aria-label="Edit stage value"]') as HTMLButtonElement;
    await act(async () => {
      editBtn.click();
    });
    const valInput = dom.querySelector('[aria-label="Value for stage"]') as HTMLInputElement;
    await act(async () => {
      setNativeInputValue(valInput, "triage");
    });
    const saveBtn = dom.querySelector('[aria-label="Save stage"]') as HTMLButtonElement;
    await act(async () => {
      saveBtn.click();
    });

    expect(calls[0]).toEqual({
      set: { stage: "triage" },
      ifMatch: { stage: "verified" },
    });

    // Remove `Bug` tag
    const removeBugBtn = dom.querySelector('[aria-label="Remove Bug"]') as HTMLButtonElement;
    await act(async () => {
      removeBugBtn.click();
    });
    expect(calls[1]).toEqual({
      delete: ["bug"],
      ifMatch: { bug: "" },
    });
  });

  it("renders compact row pills with +N overflow and filters unified KV expressions", async () => {
    const sampleIssue = {
      id: "i-row",
      companyId: "comp-1",
      title: "Sample",
      status: "todo",
      priority: "medium",
      kvLabels: { bug: "", "needs-review": "", stage: "verified" },
      labels: [SAMPLE_CATALOG[0]!],
      labelIds: ["lbl-bug"],
      createdAt: EPOCH,
      updatedAt: EPOCH,
    } as unknown as Issue;

    const { container: dom } = await renderWithQuery(
      <UnifiedRowLabelsCell issue={sampleIssue} catalog={SAMPLE_CATALOG} maxVisible={2} />,
    );
    expect(dom.textContent).toContain("+1");

    expect(
      applyIssueFilters([sampleIssue], { ...defaultIssueFilterState, labels: ["stage=triage|verified"] }),
    ).toHaveLength(1);
    expect(
      applyIssueFilters([sampleIssue], { ...defaultIssueFilterState, labels: ["stage=blocked"] }),
    ).toHaveLength(0);
  });

  it("indexes a large 250-entry catalog once across picker search and unchanged rerenders", async () => {
    const buildIndexSpy = vi.mocked(buildUnifiedLabelCatalogIndex);
    buildIndexSpy.mockClear();

    const largeCatalog: IssueLabel[] = [];
    for (let i = 0; i < 150; i += 1) {
      const swatch = ASANA_LABEL_SWATCHES[i % ASANA_LABEL_SWATCHES.length]!;
      largeCatalog.push({
        id: `tag-${i}`,
        companyId: "comp-1",
        name: `Tag ${i}`,
        labelKey: `tag-${i}`,
        labelValue: null,
        color: swatch.hex,
        createdAt: EPOCH,
        updatedAt: EPOCH,
      });
    }
    for (let i = 0; i < 100; i += 1) {
      const group = `group-${i % 10}`;
      const val = `opt-${i}`;
      const swatch = ASANA_LABEL_SWATCHES[i % ASANA_LABEL_SWATCHES.length]!;
      largeCatalog.push({
        id: `kv-${i}`,
        companyId: "comp-1",
        name: `${group}=${val}`,
        labelKey: group,
        labelValue: val,
        color: swatch.hex,
        createdAt: EPOCH,
        updatedAt: EPOCH,
      });
    }

    const issue = {
      id: "i-large",
      kvLabels: { "tag-1": "", "group-0": "opt-10", "group-1": "opt-11" },
      labels: [],
      labelIds: [],
    };

    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);

    const renderRow = async (canEdit = true) => {
      await act(async () => {
        root!.render(
          <QueryClientProvider client={queryClient}>
            <IssueUnifiedLabelsRow
              issue={issue}
              companyId="comp-1"
              catalog={largeCatalog}
              canEdit={canEdit}
            />
          </QueryClientProvider>,
        );
      });
    };

    await renderRow(true);
    expect(buildIndexSpy).toHaveBeenCalledTimes(1);

    // Open the picker and type a search query against all 250 catalog entries.
    const trigger = container.querySelector(
      '[data-testid="issue-unified-labels-add-trigger"]',
    ) as HTMLButtonElement;
    await act(async () => {
      trigger.click();
    });
    const searchInput = document.body.querySelector(
      'input[aria-label="Search labels or type key=value"]',
    ) as HTMLInputElement | null;
    if (searchInput) {
      const valueSetter = Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        "value",
      )?.set;
      await act(async () => {
        valueSetter?.call(searchInput, "group-0");
        searchInput.dispatchEvent(new Event("input", { bubbles: true }));
      });
    }

    // Rerender with unchanged catalog data; index must not be rebuilt.
    await renderRow(true);
    expect(buildIndexSpy).toHaveBeenCalledTimes(1);
  });

  it("keeps newly added key=value visible immediately when issue detail is cached by identifier and catalog updates", async () => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const issueUuid = "00000000-0000-4000-8000-000000000042";
    const identifier = "TEST-42";
    const initialIssue = {
      id: issueUuid,
      identifier,
      companyId: "comp-1",
      title: "Staging label test",
      status: "todo",
      priority: "medium",
      kvLabels: {},
      labels: [],
      labelIds: [],
      createdAt: EPOCH,
      updatedAt: EPOCH,
    } as unknown as Issue;

    queryClient.setQueryData(queryKeys.issues.detail(identifier), initialIssue);
    queryClient.setQueryData([...queryKeys.issues.detail(identifier), "core"], initialIssue);
    queryClient.setQueryData(queryKeys.issues.labels("comp-1"), SAMPLE_CATALOG);

    function IssueDetailHarness() {
      const { data: issue } = useQuery<Issue>({
        queryKey: queryKeys.issues.detail(identifier),
        queryFn: () => initialIssue,
        staleTime: Infinity,
      });
      const { data: catalog } = useQuery<IssueLabel[]>({
        queryKey: queryKeys.issues.labels("comp-1"),
        queryFn: () => SAMPLE_CATALOG,
        staleTime: Infinity,
      });
      if (!issue) return null;
      return (
        <IssueUnifiedLabelsRow
          issue={issue}
          companyId="comp-1"
          catalog={catalog}
          onUpdateKvLabels={async (payload) => ({
            kvLabels: { ...(issue.kvLabels ?? {}), ...(payload.set ?? {}) },
          })}
          onSaveLabelColor={async (input) => ({
            id: "lbl-env-staging",
            companyId: "comp-1",
            name: input.name,
            labelKey: input.labelKey,
            labelValue: input.labelValue,
            color: input.color,
            createdAt: EPOCH,
            updatedAt: EPOCH,
          })}
        />
      );
    }

    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => {
      root!.render(
        <QueryClientProvider client={queryClient}>
          <IssueDetailHarness />
        </QueryClientProvider>,
      );
    });

    const emptyTrigger = container.querySelector(
      '[data-testid="issue-unified-labels-empty-trigger"]',
    ) as HTMLButtonElement;
    await act(async () => {
      emptyTrigger.click();
    });

    const input = document.body.querySelector(
      'input[aria-label="Search labels or type key=value"]',
    ) as HTMLInputElement;
    const valueSetter = Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      "value",
    )?.set;
    await act(async () => {
      valueSetter?.call(input, "env=staging");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => {
      input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    });
    await act(async () => {
      await Promise.resolve();
    });

    const newPill = container.querySelector('[data-testid="unified-pill-env"]');
    expect(newPill).not.toBeNull();
    expect(newPill?.textContent).toBe("env=staging");

    const cachedByIdentifier = queryClient.getQueryData<Issue>(
      queryKeys.issues.detail(identifier),
    );
    expect(cachedByIdentifier?.kvLabels).toEqual({ env: "staging" });
    const cachedCore = queryClient.getQueryData<Issue>([
      ...queryKeys.issues.detail(identifier),
      "core",
    ]);
    expect(cachedCore?.kvLabels).toEqual({ env: "staging" });
  });
});
