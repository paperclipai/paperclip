import { repoRelative } from "./oversized-test-files.mjs";
import { specFile } from "./oversized-test-files-playwright.mjs";

// One bounded metadata record per executed Playwright spec file, compatible
// with multi-worker parallel shards where console gap attribution is invalid.
export const e2eTimingPrefix = "PAPERCLIP_E2E_TIMING ";

export default class E2eTimingReporter {
  constructor({ write = (line) => console.log(line), root } = {}) {
    this.write = write;
    this.root = root;
    this.totals = new Map();
  }

  printsToStdio() {
    return false;
  }

  onTestEnd(test, result) {
    try {
      if (result.status === "skipped" || !Number.isFinite(result.duration) || result.duration < 0) return;
      const file = specFile(test);
      if (typeof file !== "string" || !file) return;
      this.totals.set(file, (this.totals.get(file) ?? 0) + result.duration);
    } catch {
      // A diagnostic reporter must never change a test result.
    }
  }

  onEnd() {
    try {
      const entries = [...this.totals.entries()]
        .map(([absFile, durationMs]) => [repoRelative(absFile, this.root), Math.ceil(durationMs)])
        .filter(([file]) => /^tests\/e2e\/.+\.spec\.[cm]?[jt]sx?$/.test(file)
          && !file.split("/").some((part) => part === ".." || part === "." || part === ""))
        .sort(([a], [b]) => a.localeCompare(b));
      for (const [file, durationMs] of entries) {
        this.write(e2eTimingPrefix + JSON.stringify({ version: 1, file, durationMs }));
      }
    } catch {
      // A diagnostic reporter must never change a test result.
    }
  }
}
