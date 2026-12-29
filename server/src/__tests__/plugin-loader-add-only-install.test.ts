import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { installAddOnlyNpmPackage, withInstallDirLock } from "../services/plugin-loader.js";

const installedLock = {
  name: "plugins",
  lockfileVersion: 3,
  packages: {
    "": { dependencies: { "plugin-a": "^1.0.0" } },
    "node_modules/plugin-a": { version: "1.0.0", resolved: "https://registry/plugin-a-1.0.0.tgz", integrity: "sha512-a1" },
  },
};
const installedPackageJson = { dependencies: { "plugin-a": "^1.0.0" } };

function prefixOf(args: readonly string[]): string {
  return args[args.indexOf("--prefix") + 1]!;
}

/** Fake npm: a lockfile-only run writes `stagedLock`, a live run calls `onLiveInstall`. */
function fakeNpm(stagedLock: object, onLiveInstall: () => Promise<void> = async () => {}) {
  return vi.fn(async (_file: string, args: readonly string[]) => {
    const prefix = prefixOf(args);
    if (args.includes("--package-lock-only")) {
      await writeFile(path.join(prefix, "package.json"), JSON.stringify({ dependencies: { staged: "1" } }));
      await writeFile(path.join(prefix, "package-lock.json"), JSON.stringify(stagedLock));
      return;
    }
    await onLiveInstall();
  });
}

describe("installAddOnlyNpmPackage", () => {
  let installDir: string;

  beforeEach(async () => {
    installDir = await mkdtemp(path.join(os.tmpdir(), "plugin-add-only-"));
    await mkdir(path.join(installDir, "node_modules"));
    await writeFile(path.join(installDir, "package.json"), JSON.stringify(installedPackageJson));
    await writeFile(path.join(installDir, "package-lock.json"), JSON.stringify(installedLock));
  });

  afterEach(async () => {
    await rm(installDir, { recursive: true, force: true });
  });

  it("refuses an install that would change an installed package and leaves the live files alone", async () => {
    const npm = fakeNpm({
      ...installedLock,
      packages: {
        ...installedLock.packages,
        "node_modules/plugin-a": { version: "2.0.0", resolved: "https://registry/plugin-a-2.0.0.tgz", integrity: "sha512-a2" },
      },
    });

    await expect(installAddOnlyNpmPackage(installDir, "plugin-a@2.0.0", npm))
      .rejects.toThrow("would change packages that are already installed (node_modules/plugin-a)");

    expect(npm).toHaveBeenCalledTimes(1);
    expect(prefixOf(npm.mock.calls[0]![1])).not.toBe(installDir);
    expect(JSON.parse(await readFile(path.join(installDir, "package-lock.json"), "utf8"))).toEqual(installedLock);
    expect(JSON.parse(await readFile(path.join(installDir, "package.json"), "utf8"))).toEqual(installedPackageJson);
  });

  it("installs the staged lockfile when the install only adds packages", async () => {
    const stagedLock = {
      ...installedLock,
      packages: {
        ...installedLock.packages,
        "node_modules/plugin-b": { version: "1.0.0", resolved: "https://registry/plugin-b-1.0.0.tgz", integrity: "sha512-b1" },
      },
    };
    const npm = fakeNpm(stagedLock);

    await installAddOnlyNpmPackage(installDir, "plugin-b", npm);

    expect(npm).toHaveBeenCalledTimes(2);
    expect(npm.mock.calls[1]![1]).toEqual(["install", "--prefix", installDir, "--ignore-scripts"]);
    expect(JSON.parse(await readFile(path.join(installDir, "package-lock.json"), "utf8"))).toEqual(stagedLock);
  });

  it("puts the previous package.json and lockfile back when the live install fails", async () => {
    const npm = fakeNpm(
      { ...installedLock, packages: { ...installedLock.packages, "node_modules/plugin-b": { version: "1.0.0" } } },
      async () => { throw new Error("network down"); },
    );

    await expect(installAddOnlyNpmPackage(installDir, "plugin-b", npm)).rejects.toThrow("npm install failed for plugin-b");

    expect(JSON.parse(await readFile(path.join(installDir, "package-lock.json"), "utf8"))).toEqual(installedLock);
    expect(JSON.parse(await readFile(path.join(installDir, "package.json"), "utf8"))).toEqual(installedPackageJson);
  });

  it("refuses when installed packages have no lockfile to compare against", async () => {
    await rm(path.join(installDir, "package-lock.json"));
    const npm = fakeNpm(installedLock);

    await expect(installAddOnlyNpmPackage(installDir, "plugin-b", npm)).rejects.toThrow("Ask an instance admin");

    expect(npm).not.toHaveBeenCalled();
    expect(existsSync(path.join(installDir, "package-lock.json"))).toBe(false);
  });

  it("keeps both packages when two installs into the same folder overlap", async () => {
    // Fake npm that resolves like the real one: staging adds the spec to the
    // lockfile it was given, and the live install takes a while.
    const npm = vi.fn(async (_file: string, args: readonly string[]) => {
      const prefix = prefixOf(args);
      if (!args.includes("--package-lock-only")) {
        await new Promise((resolve) => setTimeout(resolve, 20));
        return;
      }
      const lockPath = path.join(prefix, "package-lock.json");
      const lock = JSON.parse(await readFile(lockPath, "utf8"));
      lock.packages[`node_modules/${args[1]}`] = { version: "1.0.0" };
      await writeFile(lockPath, JSON.stringify(lock));
    });

    await Promise.all(["plugin-b", "plugin-c"].map((spec) =>
      withInstallDirLock(installDir, () => installAddOnlyNpmPackage(installDir, spec, npm))));

    const lock = JSON.parse(await readFile(path.join(installDir, "package-lock.json"), "utf8"));
    expect(Object.keys(lock.packages)).toEqual(
      expect.arrayContaining(["node_modules/plugin-a", "node_modules/plugin-b", "node_modules/plugin-c"]),
    );
  });
});

describe("withInstallDirLock", () => {
  it("runs the next writer after one that failed", async () => {
    const dir = path.join(os.tmpdir(), "plugin-lock-test");
    await expect(withInstallDirLock(dir, async () => { throw new Error("boom"); })).rejects.toThrow("boom");
    await expect(withInstallDirLock(dir, async () => "ok")).resolves.toBe("ok");
  });
});
