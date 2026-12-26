// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { CompanyMcpSkill, FolderListItem, FolderListResult } from "@paperclipai/shared";
import { TooltipProvider } from "@/components/ui/tooltip";
import { ConnectedAppSkillsList } from "@/components/skills/ConnectedAppSkills";
import { DiscoveryGrid, type DiscoveryCard } from "./CompanySkills";
import { DiscoveryGrid as ProductionDiscoveryGrid } from "./CompanySkills.production";

vi.mock("@/lib/router", async () => await import("react-router-dom"));
vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);

const originalIntersectionObserver = globalThis.IntersectionObserver;

afterEach(() => {
  document.body.innerHTML = "";
  if (originalIntersectionObserver === undefined) {
    Reflect.deleteProperty(globalThis, "IntersectionObserver");
  } else {
    vi.stubGlobal("IntersectionObserver", originalIntersectionObserver);
  }
});

function makeDiscoveryCards(count: number, prefix = "Skill"): DiscoveryCard[] {
  return Array.from({ length: count }, (_, index) => ({
    key: `catalog/${prefix.toLowerCase()}-${index}`,
    skillId: null,
    folderId: null,
    catalogRef: `catalog:${prefix.toLowerCase()}-${index}`,
    slug: `${prefix.toLowerCase()}-${index}`,
    name: `${prefix} ${String(index).padStart(3, "0")}`,
    tagline: `Tagline for ${prefix} ${index}`,
    description: `Description for ${prefix} ${index}`,
    author: "Paperclip",
    version: "1.0.0",
    sourceLabel: "Catalog",
    sourceBadge: "catalog",
    sourceKind: "optional",
    installed: false,
    required: false,
    agentCount: 0,
    starCount: 0,
    forkCount: 0,
    forkedFrom: false,
    categories: [index % 2 === 0 ? "engineering" : "design"],
    iconUrl: null,
    color: null,
    updatedAt: 1704067200000 + index,
  }));
}

function makeConnectedAppSkills(count: number): CompanyMcpSkill[] {
  return Array.from({ length: count }, (_, index) => ({
    id: `mcp-skill-${index}`,
    companyId: "company-1",
    connectionId: "conn-1",
    appSlug: "linear",
    appName: "Linear",
    skillUri: `mcp://linear/skills/skill-${index}`,
    name: `Connected Skill ${String(index).padStart(2, "0")}`,
    description: `Connected app skill ${index}`,
    status: index < 7 ? "pending_review" : "approved",
    statusReason: null,
    manifestDigest: `sha256:${index}`,
    fileCount: 2,
    totalBytes: 1024,
    nameCollision: false,
    requestedTools: [],
    allowedToolsApproved: false,
    reviewedAt: index < 7 ? null : "2026-01-01T00:00:00.000Z",
    lastSeenAt: "2026-01-01T00:00:00.000Z",
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
  }));
}

function renderDiscoveryGrid(
  host: HTMLElement,
  props: Partial<Parameters<typeof DiscoveryGrid>[0]> & { cards: DiscoveryCard[] },
) {
  return (
    <MemoryRouter>
      <TooltipProvider>
        <DiscoveryGrid
          tab="discover"
          categories={[{ slug: "engineering", count: 142 }, { slug: "design", count: 141 }]}
          categoryTotal={props.cards.length}
          activeCategory={null}
          onCategoryChange={() => {}}
          search=""
          onSearchChange={() => {}}
          sort="alphabetical"
          onSortChange={() => {}}
          onOpenCard={() => {}}
          loading={false}
          error={null}
          totalCount={props.cards.length}
          onCreate={() => {}}
          onImport={() => {}}
          onImportFromProject={() => {}}
          onBrowseDiscover={() => {}}
          onScan={() => {}}
          scanPending={false}
          scanStatus={null}
          {...props}
        />
      </TooltipProvider>
    </MemoryRouter>
  );
}

function countSkillCards(host: HTMLElement): number {
  return host.querySelectorAll('[role="listitem"], [role="button"][tabindex="0"]').length;
}

describe("DiscoveryGrid progressive rendering", () => {
  it("mounts 48 cards initially for a 283-card catalog, reveals more on click and intersection, and resets on filter change", async () => {
    const observerCallbacks: IntersectionObserverCallback[] = [];
    class MockIntersectionObserver {
      constructor(callback: IntersectionObserverCallback) {
        observerCallbacks.push(callback);
      }
      observe() {}
      unobserve() {}
      disconnect() {}
    }
    vi.stubGlobal("IntersectionObserver", MockIntersectionObserver);

    const cards = makeDiscoveryCards(283);
    const host = document.body.appendChild(document.createElement("div"));
    const root = createRoot(host);

    await act(async () => {
      root.render(renderDiscoveryGrid(host, { cards }));
    });

    // Total count header stays accurate while DOM mounts only the first 48 cards.
    expect(host.textContent).toContain("283 skills");
    expect(countSkillCards(host)).toBe(48);

    // Click "Show more (235 remaining)" to reveal the next 48 cards -> 96.
    const showMoreButton = Array.from(host.querySelectorAll("button")).find((btn) =>
      /show more\s*\(235 remaining\)/i.test(btn.textContent ?? ""),
    );
    expect(showMoreButton).toBeDefined();
    await act(async () => {
      showMoreButton!.click();
    });
    expect(countSkillCards(host)).toBe(96);

    // Triggering IntersectionObserver reveals another 48 cards -> 144.
    const latestCallback = observerCallbacks[observerCallbacks.length - 1];
    expect(latestCallback).toBeDefined();
    await act(async () => {
      latestCallback!(
        [{ isIntersecting: true } as IntersectionObserverEntry],
        {} as IntersectionObserver,
      );
    });
    expect(countSkillCards(host)).toBe(144);

    // Changing search/category resets visible cards back to 48 while preserving total count.
    const filteredCards = makeDiscoveryCards(120, "Filtered");
    await act(async () => {
      root.render(renderDiscoveryGrid(host, { cards: filteredCards, search: "Filtered" }));
    });
    expect(host.textContent).toContain("120 skills");
    expect(countSkillCards(host)).toBe(48);

    // Returning to the original filter (A -> B -> A) stays reset at 48 instead of restoring 144.
    await act(async () => {
      root.render(renderDiscoveryGrid(host, { cards, search: "" }));
    });
    expect(host.textContent).toContain("283 skills");
    expect(countSkillCards(host)).toBe(48);

    await act(async () => root.unmount());
  });

  it("attaches IntersectionObserver after loading clears with unchanged cached cards", async () => {
    const observedTargets: Element[] = [];
    const observerCallbacks: IntersectionObserverCallback[] = [];
    class MockIntersectionObserver {
      constructor(callback: IntersectionObserverCallback) {
        observerCallbacks.push(callback);
      }
      observe(target: Element) {
        observedTargets.push(target);
      }
      unobserve() {}
      disconnect() {}
    }
    vi.stubGlobal("IntersectionObserver", MockIntersectionObserver);

    const cards = makeDiscoveryCards(120);
    const host = document.body.appendChild(document.createElement("div"));
    const root = createRoot(host);

    await act(async () => {
      root.render(renderDiscoveryGrid(host, { cards, loading: true }));
    });
    expect(observedTargets.length).toBe(0);

    await act(async () => {
      root.render(renderDiscoveryGrid(host, { cards, loading: false }));
    });
    expect(observedTargets.length).toBe(1);
    expect(countSkillCards(host)).toBe(48);

    const latestCallback = observerCallbacks[observerCallbacks.length - 1];
    expect(latestCallback).toBeDefined();
    await act(async () => {
      latestCallback!(
        [{ isIntersecting: true } as IntersectionObserverEntry],
        {} as IntersectionObserver,
      );
    });
    expect(countSkillCards(host)).toBe(96);

    await act(async () => root.unmount());
  });

  it("moves focus to the first newly revealed card on manual Show more, without stealing focus on observer reveals", async () => {
    const observerCallbacks: IntersectionObserverCallback[] = [];
    class MockIntersectionObserver {
      constructor(callback: IntersectionObserverCallback) {
        observerCallbacks.push(callback);
      }
      observe() {}
      unobserve() {}
      disconnect() {}
    }
    vi.stubGlobal("IntersectionObserver", MockIntersectionObserver);

    const cards = makeDiscoveryCards(150);
    const host = document.body.appendChild(document.createElement("div"));
    const root = createRoot(host);

    await act(async () => {
      root.render(renderDiscoveryGrid(host, { cards }));
    });

    const showMoreButton = Array.from(host.querySelectorAll("button")).find((btn) =>
      /show more\s*\(102 remaining\)/i.test(btn.textContent ?? ""),
    );
    expect(showMoreButton).toBeDefined();
    showMoreButton!.focus();
    await act(async () => {
      showMoreButton!.click();
    });

    expect(countSkillCards(host)).toBe(96);
    expect(document.activeElement?.textContent).toContain("Skill 048");

    // Observer-triggered reveal must NOT move focus away from the currently focused element.
    const previousFocus = document.activeElement;
    const latestCallback = observerCallbacks[observerCallbacks.length - 1];
    await act(async () => {
      latestCallback!(
        [{ isIntersecting: true } as IntersectionObserverEntry],
        {} as IntersectionObserver,
      );
    });
    expect(countSkillCards(host)).toBe(144);
    expect(document.activeElement).toBe(previousFocus);

    await act(async () => root.unmount());
  });

  it("keeps folder lookups O(F) and lazy-mounts move menus for large installed collections built from shipped catalog data", async () => {
    const shippedCatalog = await vi.importActual<{
      default: { skills: Array<{ id: string; key: string; slug: string; name: string; description: string; category: string }> };
    }>("../../../packages/skills-catalog/generated/catalog.json");
    const baseSkills = shippedCatalog.default.skills;
    expect(baseSkills.length).toBeGreaterThan(0);

    const folderCount = 40;
    const rawFolders: FolderListItem[] = Array.from({ length: folderCount }, (_, index) => ({
      id: `folder-${index}`,
      companyId: "company-1",
      kind: "skill",
      parentId: null,
      name: `Folder ${index}`,
      slug: `folder-${index}`,
      systemKey: null,
      path: `folder-${index}`,
      depth: 0,
      color: null,
      position: index,
      itemCount: 8,
      createdAt: new Date("2026-01-01T00:00:00.000Z"),
      updatedAt: new Date("2026-01-01T00:00:00.000Z"),
    }));

    // Deterministic throwing counter: an O(N * F) per-card folders.find() scan
    // over 48 cards * 40 folders would exceed the linear budget immediately.
    let folderElementReads = 0;
    const maxLinearFolderReads = folderCount * 4;
    const trackedFolders = new Proxy(rawFolders, {
      get(target, prop, receiver) {
        if (typeof prop === "string" && /^\d+$/.test(prop)) {
          folderElementReads += 1;
          if (folderElementReads > maxLinearFolderReads) {
            throw new Error(
              `Folder array scanned ${folderElementReads} times (budget ${maxLinearFolderReads}) — expected O(1) foldersById Map lookup`,
            );
          }
        }
        return Reflect.get(target, prop, receiver);
      },
    });
    const folderResult: FolderListResult = {
      kind: "skill",
      folders: trackedFolders,
      unfiledCount: 0,
      allCount: 283,
    };

    const cards: DiscoveryCard[] = Array.from({ length: 283 }, (_, index) => {
      const seed = baseSkills[index % baseSkills.length]!;
      return {
        key: `${seed.key}#${index}`,
        skillId: `installed-skill-${index}`,
        folderId: `folder-${index % folderCount}`,
        catalogRef: null,
        slug: `${seed.slug}-${index}`,
        name: `${seed.name} ${index}`,
        tagline: seed.description,
        description: seed.description,
        author: "Paperclip",
        version: "1.0.0",
        sourceLabel: "Catalog",
        sourceBadge: "catalog",
        sourceKind: "optional",
        installed: true,
        required: false,
        agentCount: 1,
        starCount: 0,
        forkCount: 0,
        forkedFrom: false,
        categories: [seed.category],
        iconUrl: null,
        color: null,
        updatedAt: 1704067200000 + index,
      };
    });

    const host = document.body.appendChild(document.createElement("div"));
    const root = createRoot(host);

    await act(async () => {
      root.render(
        renderDiscoveryGrid(host, {
          tab: "installed",
          cards,
          search: baseSkills[0]!.name.slice(0, 3),
          folderResult,
          selectMode: true,
          selectedSkillIds: ["installed-skill-0", "installed-skill-5"],
          onSelectCard: () => {},
          onMoveCard: () => {},
          onCreateFolderAndMoveCard: () => {},
          onOpenMoveCard: () => {},
        }),
      );
    });

    expect(countSkillCards(host)).toBe(48);
    expect(folderElementReads).toBeLessThanOrEqual(maxLinearFolderReads);
    // Folder badges rendered via O(1) foldersById lookup.
    expect(host.textContent).toContain("Folder 0");
    // Lazy menu: MoveToMenu / DropdownMenuContent is NOT mounted before opening.
    expect(host.textContent).not.toContain("Move to folder…");
    expect(host.querySelectorAll('button[aria-label^="More actions for "]').length).toBe(48);

    await act(async () => root.unmount());
  });

  it("shares 48-card progressive batching on the production DiscoveryGrid variant", async () => {
    const cards = makeDiscoveryCards(120);
    const host = document.body.appendChild(document.createElement("div"));
    const root = createRoot(host);

    await act(async () => {
      root.render(
        <MemoryRouter>
          <TooltipProvider>
            <ProductionDiscoveryGrid
              tab="catalog"
              onTabChange={() => {}}
              tabCounts={{ all: 120, installed: 0, catalog: 120, bundled: 0, review: 0 }}
              categories={[{ slug: "engineering", count: 60 }, { slug: "design", count: 60 }]}
              categoryTotal={cards.length}
              activeCategory={null}
              onCategoryChange={() => {}}
              search=""
              onSearchChange={() => {}}
              sort="alphabetical"
              onSortChange={() => {}}
              cards={cards}
              onOpenCard={() => {}}
              loading={false}
              error={null}
              totalCount={cards.length}
              onCreate={() => {}}
              onImport={() => {}}
              onImportFromProject={() => {}}
              onBrowseCatalog={() => {}}
              onScan={() => {}}
              scanPending={false}
              scanStatus={null}
            />
          </TooltipProvider>
        </MemoryRouter>,
      );
    });

    expect(host.textContent).toContain("120 skills");
    expect(countSkillCards(host)).toBe(48);
    const showMoreButton = Array.from(host.querySelectorAll("button")).find((btn) =>
      /show more\s*\(72 remaining\)/i.test(btn.textContent ?? ""),
    );
    expect(showMoreButton).toBeDefined();
    await act(async () => {
      showMoreButton!.click();
    });
    expect(countSkillCards(host)).toBe(96);

    await act(async () => root.unmount());
  });

  it("works when IntersectionObserver is unavailable and reveals remaining cards via the button", async () => {
    Reflect.deleteProperty(globalThis, "IntersectionObserver");
    const cards = makeDiscoveryCards(60);
    const host = document.body.appendChild(document.createElement("div"));
    const root = createRoot(host);

    await act(async () => {
      root.render(renderDiscoveryGrid(host, { cards }));
    });

    expect(countSkillCards(host)).toBe(48);
    const showMoreButton = Array.from(host.querySelectorAll("button")).find((btn) =>
      /show more\s*\(12 remaining\)/i.test(btn.textContent ?? ""),
    );
    expect(showMoreButton).toBeDefined();
    await act(async () => {
      showMoreButton!.click();
    });
    expect(countSkillCards(host)).toBe(60);
    expect(
      Array.from(host.querySelectorAll("button")).find((btn) =>
        /show more/i.test(btn.textContent ?? ""),
      ),
    ).toBeUndefined();

    await act(async () => root.unmount());
  });
});

describe("ConnectedAppSkillsList collapsible rows", () => {
  it("renders 5 rows initially for 25 connected-app skills, preserves review counts, and expands/collapses on toggle", async () => {
    const skills = makeConnectedAppSkills(25);
    const host = document.body.appendChild(document.createElement("div"));
    const root = createRoot(host);

    await act(async () => {
      root.render(<ConnectedAppSkillsList skills={skills} />);
    });

    expect(host.textContent).toContain("7 waiting for review.");
    expect(host.querySelectorAll("li").length).toBe(5);

    const expandButton = Array.from(host.querySelectorAll("button")).find((btn) =>
      /show all 25 skills/i.test(btn.textContent ?? ""),
    );
    expect(expandButton).toBeDefined();
    await act(async () => {
      expandButton!.click();
    });
    expect(host.querySelectorAll("li").length).toBe(25);

    const collapseButton = Array.from(host.querySelectorAll("button")).find((btn) =>
      /show less/i.test(btn.textContent ?? ""),
    );
    expect(collapseButton).toBeDefined();
    await act(async () => {
      collapseButton!.click();
    });
    expect(host.querySelectorAll("li").length).toBe(5);

    await act(async () => root.unmount());
  });

  it("renders all rows directly without a toggle button when 5 or fewer skills exist", async () => {
    const skills = makeConnectedAppSkills(5);
    const host = document.body.appendChild(document.createElement("div"));
    const root = createRoot(host);

    await act(async () => {
      root.render(<ConnectedAppSkillsList skills={skills} />);
    });

    expect(host.querySelectorAll("li").length).toBe(5);
    expect(
      Array.from(host.querySelectorAll("button")).find((btn) =>
        /show all|show less/i.test(btn.textContent ?? ""),
      ),
    ).toBeUndefined();

    await act(async () => root.unmount());
  });

  it("transitions between empty and populated skills without crashing", async () => {
    const skills = makeConnectedAppSkills(3);
    const host = document.body.appendChild(document.createElement("div"));
    const root = createRoot(host);

    await act(async () => {
      root.render(<ConnectedAppSkillsList skills={[]} showEmptyState />);
    });
    expect(host.textContent).toContain("No skills waiting for review");

    await act(async () => {
      root.render(<ConnectedAppSkillsList skills={skills} showEmptyState />);
    });
    expect(host.querySelectorAll("li").length).toBe(3);

    await act(async () => {
      root.render(<ConnectedAppSkillsList skills={[]} showEmptyState />);
    });
    expect(host.textContent).toContain("No skills waiting for review");

    await act(async () => root.unmount());
  });

  it("counts Needs review and Reviewed group badges from the filtered search results", async () => {
    const skills: CompanyMcpSkill[] = [
      ...makeConnectedAppSkills(5).map((s, i) => ({
        ...s,
        status: "pending_review" as const,
        name: i === 0 ? "Alpha Pending" : `Other Pending ${i}`,
      })),
      ...makeConnectedAppSkills(2).map((s, i) => ({
        ...s,
        id: `approved-${i}`,
        status: "approved" as const,
        name: i === 0 ? "Alpha Approved" : `Other Approved ${i}`,
      })),
    ];
    const host = document.body.appendChild(document.createElement("div"));
    const root = createRoot(host);

    await act(async () => {
      root.render(<ConnectedAppSkillsList skills={skills} initialVisibleCount={25} />);
    });

    const searchInput = host.querySelector('input[aria-label="Search skill reviews"]') as HTMLInputElement | null;
    expect(searchInput).not.toBeNull();

    await act(async () => {
      const valueSetter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
      valueSetter?.call(searchInput, "Alpha");
      searchInput!.dispatchEvent(new Event("input", { bubbles: true }));
    });

    const headings = Array.from(host.querySelectorAll("h3"));
    const needsReviewHeading = headings.find((h) => h.textContent?.trim() === "Needs review");
    const reviewedHeading = headings.find((h) => h.textContent?.trim() === "Reviewed");
    expect(needsReviewHeading?.parentElement?.textContent).toContain("1");
    expect(reviewedHeading?.parentElement?.textContent).toContain("1");
    expect(reviewedHeading?.parentElement?.textContent).not.toContain("-");

    await act(async () => root.unmount());
  });
});
