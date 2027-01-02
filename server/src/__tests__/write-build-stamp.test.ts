import { describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { resolveBuildCommit, resolveBuildVersion } from "../../scripts/write-build-stamp.mjs";

it("packages a full source commit without a Docker build argument", () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "paperclip-build-stamp-")));
  try {
    const scriptDir = join(root, "server", "scripts");
    mkdirSync(scriptDir, { recursive: true });
    const script = join(scriptDir, "write-build-stamp.mjs");
    copyFileSync(new URL("../../scripts/write-build-stamp.mjs", import.meta.url), script);
    const git = (...args: string[]) => execFileSync("git", args, { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
    git("init", "--quiet");
    git("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "--allow-empty", "--no-gpg-sign", "-m", "fixture");
    const env = { ...process.env };
    delete env.PAPERCLIP_BUILD_COMMIT;
    execFileSync(process.execPath, [script], { cwd: root, env, stdio: "pipe" });
    const stamp = JSON.parse(readFileSync(join(root, "server", "dist", "build-info.json"), "utf8"));
    expect(stamp.commit).toBe(git("rev-parse", "HEAD"));
    expect(stamp.commit).toMatch(/^[0-9a-f]{40}$/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

it("stamps the release version from an extracted git archive", () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "paperclip-build-stamp-archive-")));
  try {
    const source = join(root, "source");
    const extracted = join(root, "extracted");
    mkdirSync(join(source, "server", "scripts"), { recursive: true });
    mkdirSync(extracted);
    copyFileSync(new URL("../../scripts/write-build-stamp.mjs", import.meta.url), join(source, "server", "scripts", "write-build-stamp.mjs"));
    copyFileSync(new URL("../../../.gitattributes", import.meta.url), join(source, ".gitattributes"));
    copyFileSync(new URL("../../../.git_archival.txt", import.meta.url), join(source, ".git_archival.txt"));
    const git = (...args: string[]) => execFileSync("git", args, { cwd: source, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
    const commit = (message: string) => git("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "--allow-empty", "--no-gpg-sign", "-m", message);
    git("init", "--quiet");
    git("add", ".");
    commit("release");
    git("tag", "v2026.1214.0");
    commit("after release");
    const archive = join(root, "source.tar");
    git("archive", "--format=tar", "-o", archive, "HEAD");
    execFileSync("tar", ["-xf", archive, "-C", extracted]);
    const env: NodeJS.ProcessEnv = { ...process.env, GIT_CEILING_DIRECTORIES: root };
    delete env.PAPERCLIP_BUILD_COMMIT;
    delete env.PAPERCLIP_BUILD_VERSION;
    execFileSync(process.execPath, [join(extracted, "server", "scripts", "write-build-stamp.mjs")], { cwd: extracted, env, stdio: "pipe" });
    const stamp = JSON.parse(readFileSync(join(extracted, "server", "dist", "build-info.json"), "utf8"));
    expect(stamp.version).toBe(`v2026.1214.0-1-g${git("rev-parse", "--short", "HEAD")}`);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

describe("resolveBuildCommit", () => {
  it("prefers the git commit over the supplied environment commit", () => {
    expect(resolveBuildCommit("aaaaaaa", "bbbbbbb")).toBe("aaaaaaa");
  });

  it("falls back to PAPERCLIP_BUILD_COMMIT when git gives no commit", () => {
    // A Docker image build excludes `.git`, so the git lookup returns null. The
    // image build passes the commit in the environment instead.
    expect(resolveBuildCommit(null, "bbbbbbb")).toBe("bbbbbbb");
  });

  it("trims the supplied commit", () => {
    expect(resolveBuildCommit(null, "  bbbbbbb\n")).toBe("bbbbbbb");
  });

  it("returns null when neither git nor the environment gives a commit", () => {
    expect(resolveBuildCommit(null, undefined)).toBe(null);
  });

  it("treats an empty supplied commit as absent", () => {
    expect(resolveBuildCommit(null, "")).toBe(null);
    expect(resolveBuildCommit(null, "   ")).toBe(null);
  });
});

describe("resolveBuildVersion", () => {
  it("prefers the supplied build version", () => {
    expect(resolveBuildVersion("v2026.1214.0-12-gabcdef0", "describe: v2025.1.1")).toBe("v2026.1214.0-12-gabcdef0");
  });

  it("reads the describe value expanded by git archive", () => {
    expect(resolveBuildVersion(undefined, "describe: v2026.1214.0-1067-g5871f33d69\ncommit: abc\n")).toBe("v2026.1214.0-1067-g5871f33d69");
    expect(resolveBuildVersion("", "describe: v2026.916.1\n")).toBe("v2026.916.1");
  });

  it("ignores unexpanded placeholders and non-release values", () => {
    expect(resolveBuildVersion(undefined, "describe: $Format:%(describe:tags=true,match=v*)$\n")).toBeNull();
    expect(resolveBuildVersion(undefined, "describe: canary/v2026.706.0-canary.1\n")).toBeNull();
    expect(resolveBuildVersion(undefined, null)).toBeNull();
  });
});
