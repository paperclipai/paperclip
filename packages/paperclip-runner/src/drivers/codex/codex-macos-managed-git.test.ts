import { lstatSync, realpathSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createIsolatedCodexAppServerArgs } from "./codex-security-config.js";

vi.mock("node:fs", async importOriginal => {
  const fs = await importOriginal<typeof import("node:fs")>();
  return {
    ...fs,
    lstatSync: vi.fn(fs.lstatSync),
    realpathSync: Object.assign(vi.fn(fs.realpathSync), { native: fs.realpathSync.native }),
  };
});

const clt = "/Library/Developer/CommandLineTools/usr";
const git = `${clt}/bin/git`;
const helpers = `${clt}/libexec/git-core`;
const config = `${clt}/share/git-core/gitconfig`;
const marker = "PAPERCLIP_RUNNER_MACOS_CLT_GIT";
const platform = Object.getOwnPropertyDescriptor(process, "platform")!;

function policy(resources: { changed?: string; target?: string; uid?: number; writable?: boolean } = {}): string {
  Object.defineProperty(process, "platform", { ...platform, value: "darwin" });
  vi.mocked(realpathSync).mockImplementation(path => {
    const file = String(path);
    return file === resources.changed && resources.target ? resources.target : file;
  });
  vi.mocked(lstatSync).mockImplementation(path => {
    const file = String(path);
    const changed = file === resources.changed;
    const isFile = file === git || file === config;
    return {
      isDirectory: () => !isFile,
      isFile: () => isFile,
      uid: changed ? resources.uid ?? 0 : 0,
      mode: changed && resources.writable ? 0o775 : 0o755,
    } as ReturnType<typeof lstatSync>;
  });
  return createIsolatedCodexAppServerArgs({
    PAPERCLIP_GITHUB_AUTH_MODE: "managed",
    PAPERCLIP_GITHUB_LAUNCHER_DIR: "/test/managed",
  }).join("\n");
}

afterEach(() => {
  Object.defineProperty(process, "platform", platform);
  vi.mocked(realpathSync).mockReset();
  vi.mocked(lstatSync).mockReset();
});

describe("macOS managed Git resources", () => {
  it("grants approved CLT resources only as read-only", () => {
    const args = policy();
    expect(args).toContain(marker);
    for (const file of [git, helpers, config]) {
      expect(args).toContain(`"${file}"="read"`);
      expect(args).not.toContain(`"${file}"="write"`);
    }
  });

  it.each([
    { changed: git, target: "/unrelated/git" },
    { changed: git, uid: 501 },
    { changed: git, writable: true },
    { changed: `${clt}/bin`, writable: true },
  ])("leaves the CLT marker and Git grants unset when the binary is untrusted (%j)", failure => {
    const args = policy(failure);
    expect(args).not.toContain(marker);
    expect(args).not.toContain(clt);
    expect(args).not.toContain("/unrelated/git");
  });

  it.each([
    { changed: helpers, target: "/unrelated/git-core" },
    { changed: `${clt}/libexec`, writable: true },
    { changed: config, writable: true },
  ])("excludes unsafe optional CLT resources without denying the binary (%j)", failure => {
    const args = policy(failure);
    const rejected = failure.changed === config ? config : helpers;
    expect(args).toContain(marker);
    expect(args).toContain(`"${git}"="read"`);
    expect(args).not.toContain(`"${rejected}"="read"`);
    expect(args).not.toContain("/unrelated/git-core");
  });
});
