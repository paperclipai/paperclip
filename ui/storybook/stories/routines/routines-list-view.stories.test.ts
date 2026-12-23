// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import { activatePreparedFixtures } from "../../support/capability-gaps/api";
import meta, { Default, GroupedByFolder, ClassicSelection } from "./routines-list-view.stories";

async function readStoryFixtures(parameters: Record<string, unknown> = {}) {
  const cleanup = meta.beforeEach?.({ parameters } as never);
  activatePreparedFixtures();
  try {
    const [routinesRes, foldersRes] = await Promise.all([
      window.fetch("/api/companies/company-storybook/routines"),
      window.fetch("/api/companies/company-storybook/folders"),
    ]);
    const routines = (await routinesRes.json()) as Array<{ id: string; folderId: string | null }>;
    const foldersPayload = (await foldersRes.json()) as {
      folders: Array<{ id: string; name: string }>;
      allCount: number;
      unfiledCount: number;
    };
    return { routines, foldersPayload };
  } finally {
    if (typeof cleanup === "function") cleanup();
  }
}

describe("routines-list-view Storybook fixtures", () => {
  it("omits folder IDs in no-folder stories so routines do not reference missing folders", async () => {
    const { routines, foldersPayload } = await readStoryFixtures(Default.parameters ?? {});
    expect(foldersPayload.folders).toEqual([]);
    expect(foldersPayload.allCount).toBe(routines.length);
    expect(foldersPayload.unfiledCount).toBe(routines.length);
    expect(routines.every((routine) => routine.folderId === null)).toBe(true);
  });

  it("keeps valid folder IDs in folder-enabled stories", async () => {
    for (const story of [GroupedByFolder, ClassicSelection]) {
      const { routines, foldersPayload } = await readStoryFixtures(story.parameters ?? {});
      const folderIds = new Set(foldersPayload.folders.map((folder) => folder.id));
      expect(folderIds).toEqual(new Set(["folder-review", "folder-ops"]));
      expect(foldersPayload.unfiledCount).toBe(1);
      expect(routines.find((routine) => routine.id === "weekly-review")?.folderId).toBe("folder-review");
      expect(routines.find((routine) => routine.id === "nightly-triage")?.folderId).toBe("folder-ops");
      expect(routines.find((routine) => routine.id === "daily-summary")?.folderId).toBeNull();
      for (const routine of routines) {
        if (routine.folderId !== null) {
          expect(folderIds.has(routine.folderId)).toBe(true);
        }
      }
    }
  });
});
