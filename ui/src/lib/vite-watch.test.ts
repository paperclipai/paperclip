import { EventEmitter } from "node:events";
import { describe, expect, it, vi } from "vitest";
import {
  createUiDevWatchOptions,
  formatUiDevWatchErrorHint,
  shouldIgnoreUiDevWatchPath,
  uiWatchErrorHintPlugin,
} from "./vite-watch";

const WATCHER_LIMIT_ERROR = Object.assign(
  new Error("ENOSPC: System limit for number of file watchers reached, watch '/home/dev/paperclip'"),
  { code: "ENOSPC", syscall: "watch" },
);

describe("shouldIgnoreUiDevWatchPath", () => {
  it("ignores test-only files and folders", () => {
    expect(shouldIgnoreUiDevWatchPath("/repo/ui/src/components/IssuesList.test.tsx")).toBe(true);
    expect(shouldIgnoreUiDevWatchPath("/repo/ui/src/lib/issue-tree.spec.ts")).toBe(true);
    expect(shouldIgnoreUiDevWatchPath("/repo/ui/src/__tests__/helpers.ts")).toBe(true);
    expect(shouldIgnoreUiDevWatchPath("/repo/ui/tests/helpers.ts")).toBe(true);
  });

  it("keeps runtime source files watchable", () => {
    expect(shouldIgnoreUiDevWatchPath("/repo/ui/src/components/IssuesList.tsx")).toBe(false);
    expect(shouldIgnoreUiDevWatchPath("/repo/ui/src/pages/IssueDetail.tsx")).toBe(false);
  });
});

describe("createUiDevWatchOptions", () => {
  it("preserves the WSL /mnt polling fallback", () => {
    expect(createUiDevWatchOptions("/mnt/c/paperclip", {})).toMatchObject({
      usePolling: true,
      interval: 1000,
    });
  });

  it("always includes the ignored-path predicate", () => {
    expect(createUiDevWatchOptions("/Users/dotta/paperclip", {})).toHaveProperty("ignored");
  });

  it("opts into polling when PAPERCLIP_UI_USE_POLLING is set", () => {
    expect(createUiDevWatchOptions("/home/dev/paperclip", { PAPERCLIP_UI_USE_POLLING: "1" })).toMatchObject({
      usePolling: true,
      interval: 1000,
    });
  });

  it("does not opt into polling when the opt-in is unset or disabled", () => {
    expect(createUiDevWatchOptions("/home/dev/paperclip", {})).not.toHaveProperty("usePolling");
    expect(createUiDevWatchOptions("/home/dev/paperclip", { PAPERCLIP_UI_USE_POLLING: "0" })).not.toHaveProperty("usePolling");
    expect(createUiDevWatchOptions("/home/dev/paperclip", { PAPERCLIP_UI_USE_POLLING: "false" })).not.toHaveProperty("usePolling");
  });

  it("leaves CHOKIDAR_USEPOLLING to chokidar's native parsing", () => {
    expect(createUiDevWatchOptions("/home/dev/paperclip", { CHOKIDAR_USEPOLLING: "true" })).not.toHaveProperty("usePolling");
  });
});

describe("formatUiDevWatchErrorHint", () => {
  it("formats an actionable hint for the inotify watcher limit", () => {
    const hint = formatUiDevWatchErrorHint(WATCHER_LIMIT_ERROR);
    expect(hint).toContain("fs.inotify.max_user_watches=524288");
    expect(hint).toContain("PAPERCLIP_UI_USE_POLLING=1");
  });

  it("returns null for ordinary ENOSPC disk-full errors", () => {
    const diskFull = Object.assign(new Error("ENOSPC: no space left on device, write"), {
      code: "ENOSPC",
      syscall: "write",
    });
    expect(formatUiDevWatchErrorHint(diskFull)).toBeNull();
  });

  it("returns null for unrelated errors", () => {
    expect(formatUiDevWatchErrorHint(new Error("boom"))).toBeNull();
    expect(formatUiDevWatchErrorHint(null)).toBeNull();
  });
});

describe("uiWatchErrorHintPlugin", () => {
  it("warns only for watcher-limit errors", () => {
    const plugin = uiWatchErrorHintPlugin();
    expect(plugin.name).toBe("paperclip-ui-watch-error-hint");
    const watcher = new EventEmitter();
    const warn = vi.fn();
    const configureServer = plugin.configureServer as unknown as (server: unknown) => void;
    configureServer({ watcher, config: { logger: { warn } } });
    watcher.emit("error", WATCHER_LIMIT_ERROR);
    expect(warn).toHaveBeenCalledTimes(1);
    watcher.emit("error", Object.assign(new Error("ENOSPC: no space left on device, write"), {
      code: "ENOSPC",
      syscall: "write",
    }));
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it("warns once when the watcher reports repeated limit errors", () => {
    const plugin = uiWatchErrorHintPlugin();
    const watcher = new EventEmitter();
    const warn = vi.fn();
    const configureServer = plugin.configureServer as unknown as (server: unknown) => void;
    configureServer({ watcher, config: { logger: { warn } } });
    watcher.emit("error", WATCHER_LIMIT_ERROR);
    watcher.emit("error", WATCHER_LIMIT_ERROR);
    expect(warn).toHaveBeenCalledTimes(1);
  });
});
