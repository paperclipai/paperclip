import { describe, expect, it } from "vitest";
import { shouldTrackDevServerPath } from "../../../scripts/dev-runner-paths.mjs";

describe("shouldTrackDevServerPath", () => {
  it("ignores generated state, diagnostic reports, and common test file paths", () => {
    expect(
      shouldTrackDevServerPath(
        ".paperclip/worktrees/PAP-712-for-project-configuration-get-rid-of-the-overview-tab-for-now/.agents/skills/paperclip",
      ),
    ).toBe(false);
    expect(shouldTrackDevServerPath("server/report.20260416.154629.4965.0.001.json")).toBe(false);
    expect(shouldTrackDevServerPath("server/report.20260416.154636.4725.0.001.json")).toBe(false);
    expect(shouldTrackDevServerPath("server/report.20260416.154636.4965.0.002.json")).toBe(false);
    expect(shouldTrackDevServerPath("server/src/__tests__/health.test.ts")).toBe(false);
    expect(shouldTrackDevServerPath("packages/shared/src/lib/foo.test.ts")).toBe(false);
    expect(shouldTrackDevServerPath("packages/shared/src/lib/foo.spec.tsx")).toBe(false);
    expect(shouldTrackDevServerPath("packages/shared/_tests/helpers.ts")).toBe(false);
    expect(shouldTrackDevServerPath("packages/shared/tests/helpers.ts")).toBe(false);
    expect(shouldTrackDevServerPath("packages/shared/test/helpers.ts")).toBe(false);
    expect(shouldTrackDevServerPath("vitest.config.ts")).toBe(false);
    expect(shouldTrackDevServerPath("packages/shared/.DS_Store")).toBe(false);
    expect(shouldTrackDevServerPath("packages/shared/._index.ts")).toBe(false);
    expect(shouldTrackDevServerPath("packages/shared/.AppleDouble")).toBe(false);
    expect(shouldTrackDevServerPath("packages/shared/.AppleDouble/index.ts")).toBe(false);
    expect(shouldTrackDevServerPath("server/Thumbs.db")).toBe(false);
    expect(shouldTrackDevServerPath("packages/db/Desktop.ini")).toBe(false);
    expect(shouldTrackDevServerPath("packages/db/desktop.ini")).toBe(false);
  });

  it("keeps runtime paths restart-relevant", () => {
    expect(shouldTrackDevServerPath("server/src/routes/health.ts")).toBe(true);
    expect(shouldTrackDevServerPath("packages/shared/src/index.ts")).toBe(true);
    expect(shouldTrackDevServerPath("server/src/testing/runtime.ts")).toBe(true);
  });
});
