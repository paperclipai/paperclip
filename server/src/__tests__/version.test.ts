import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { parseGitDescribeVersion, resolveServerVersion } from "../version.js";

const gitDescribeProcess = vi.hoisted(() => vi.fn());
vi.mock("node:child_process", () => ({ execFileSync: gitDescribeProcess }));

afterEach(() => {
  gitDescribeProcess.mockReset();
  vi.unstubAllEnvs();
});

describe("parseGitDescribeVersion", () => {
  it("reports drift from the nearest release tag as a PEP 440 local version", () => {
    expect(parseGitDescribeVersion("v2026.626.0-58-g518fc71ce\n")).toBe(
      "2026.626.0+58.git.518fc71ce",
    );
  });

  it("accepts a bare release tag from an archive describe", () => {
    expect(parseGitDescribeVersion("v2026.916.1\n")).toBe("2026.916.1");
  });

  it("collapses clean on-tag checkouts to the release version", () => {
    expect(parseGitDescribeVersion("v2026.626.0-0-g012345678\n")).toBe("2026.626.0");
  });

  it("adds dirty state to the local version segment", () => {
    expect(parseGitDescribeVersion("v2026.626.0-58-g518fc71ce-dirty\n")).toBe(
      "2026.626.0+58.git.518fc71ce.dirty",
    );
  });

  it("returns null for unparseable describe output so callers can fall back", () => {
    expect(parseGitDescribeVersion("canary/v2026.706.0-canary.1")).toBeNull();
  });

  it("appends dirty suffix even when on-tag (zero commits since tag)", () => {
    expect(parseGitDescribeVersion("v2026.626.0-0-g012345678-dirty\n")).toBe(
      "2026.626.0+0.git.012345678.dirty",
    );
  });
});

describe("resolveServerVersion", () => {
  it("uses the build stamp without spawning git outside a checkout", () => {
    vi.stubEnv("GIT_DIR", "");
    gitDescribeProcess.mockClear();

    expect(resolveServerVersion({
      packageRoot: path.resolve("unpacked", "server"),
      pathExists: () => false,
      realpath: (value) => value,
      buildVersion: "v2026.1117.0-5-g012345678",
      packageVersion: "0.3.1",
    })).toBe("2026.1117.0+5.git.012345678");
    expect(gitDescribeProcess).not.toHaveBeenCalled();
  });

  it("reports the stamped CalVer for a packaged git install instead of the placeholder package version", () => {
    vi.stubEnv("GIT_DIR", "");
    expect(resolveServerVersion({
      packageRoot: path.resolve("home", ".paperclip", "node_modules", "@paperclipai", "server"),
      pathExists: () => false,
      realpath: (value) => value,
      buildVersion: "v2026.1214.0-1067-g5871f33d69",
      packageVersion: "0.3.1",
    })).toBe("2026.1214.0+1067.git.5871f33d69");
  });

  it("keeps the package version for a packaged install without a build stamp", () => {
    vi.stubEnv("GIT_DIR", "");
    expect(resolveServerVersion({
      packageRoot: path.resolve("home", ".paperclip", "node_modules", "@paperclipai", "server"),
      pathExists: () => false,
      realpath: (value) => value,
      buildVersion: null,
      packageVersion: "2026.916.1",
    })).toBe("2026.916.1");
  });

  it.each(["checkout metadata", "GIT_DIR"])("uses live git when %s is present", (metadata) => {
    const root = path.resolve("checkout", "server");
    vi.stubEnv("GIT_DIR", metadata === "GIT_DIR" ? "/custom/git-dir" : "");
    gitDescribeProcess.mockClear().mockReturnValue("v2026.1117.0-3-g012345678-dirty");

    expect(resolveServerVersion({
      packageRoot: root,
      pathExists: (value) => metadata === "checkout metadata" && value === path.join(root, "..", ".git"),
      realpath: (value) => value,
      buildVersion: "v2026.1117.0-0-g012345678",
      packageVersion: "0.3.1",
    })).toBe("2026.1117.0+3.git.012345678.dirty");
    expect(gitDescribeProcess).toHaveBeenCalledExactlyOnceWith(
      "git",
      ["describe", "--tags", "--match", "v*", "--long", "--dirty"],
      expect.objectContaining({ cwd: root }),
    );
  });

  it("returns the parsed git-derived version when git describe succeeds", () => {
    expect(
      resolveServerVersion({
        packageVersion: "2026.706.0",
        gitDescribeCommand: () => "v2026.626.0-58-g518fc71ce\n",
        debugLog: vi.fn(),
      }),
    ).toBe("2026.626.0+58.git.518fc71ce");
  });

  it("keeps the package version when git describe output is unparseable", () => {
    expect(
      resolveServerVersion({
        buildCommit: "0123456789abcdef0123456789abcdef01234567",
        packageVersion: "2026.706.0",
        gitDescribeCommand: () => "canary/v2026.706.0-canary.1",
        debugLog: vi.fn(),
      }),
    ).toBe("2026.706.0");
  });

  it("keeps the formal version for an exact release tag even when build metadata exists", () => {
    expect(
      resolveServerVersion({
        buildCommit: "0123456789abcdef0123456789abcdef01234567",
        packageVersion: "2026.706.0",
        gitDescribeCommand: () => "v2026.706.0-0-g012345678\n",
        debugLog: vi.fn(),
      }),
    ).toBe("2026.706.0");
  });

  it("falls back to package version without throwing when git is unavailable", () => {
    const debugLog = vi.fn();
    const cause = new Error("spawn git ENOENT");
    const err = Object.assign(new Error("fatal: not a git repository"), {
      code: 128,
      stderr: Buffer.from("fatal: not a git repository\n"),
      stdout: "",
      cause,
    });

    expect(
      resolveServerVersion({
        buildCommit: null,
        packageVersion: "2026.706.0",
        gitDescribeCommand: () => {
          throw err;
        },
        debugLog,
      }),
    ).toBe("2026.706.0");
    expect(debugLog).toHaveBeenCalledWith(
      expect.objectContaining({
        err: expect.objectContaining({
          cause: expect.objectContaining({ message: "spawn git ENOENT" }),
          code: 128,
          message: "fatal: not a git repository",
          stderr: "fatal: not a git repository\n",
          stdout: "",
          stack: expect.any(String),
        }),
        reason: "git_describe_unavailable",
      }),
      "falling back to package version for server version",
    );
  });

  it("uses deployment commit metadata when a source build has no git directory", () => {
    expect(
      resolveServerVersion({
        buildVersion: null,
        buildCommit: "0123456789abcdef0123456789abcdef01234567",
        packageVersion: "2026.706.0",
        gitDescribeCommand: () => {
          throw new Error("fatal: not a git repository");
        },
        debugLog: vi.fn(),
      }),
    ).toBe("2026.706.0+0.git.0123456");
  });

  it("uses the stamped build version when a Docker image has no git directory", () => {
    const debugLog = vi.fn();

    expect(
      resolveServerVersion({
        // A real CalVer describe stamped by CI wins over the coarse build-commit
        // stamp and the source placeholder — this is the analytics/debug-panel fix.
        buildVersion: "v2026.722.0-15-g4c55f0d",
        buildCommit: "0123456789abcdef0123456789abcdef01234567",
        packageVersion: "0.3.1",
        gitDescribeCommand: () => {
          throw new Error("fatal: not a git repository");
        },
        debugLog,
      }),
    ).toBe("2026.722.0+15.git.4c55f0d");
    expect(debugLog).toHaveBeenCalledWith(
      { reason: "build_version" },
      "using stamped build version for server version",
    );
  });

  it("collapses an on-tag stamped build version to the release version", () => {
    expect(
      resolveServerVersion({
        buildVersion: "v2026.722.0-0-g4c55f0d",
        packageVersion: "0.3.1",
        gitDescribeCommand: () => {
          throw new Error("no git");
        },
        debugLog: vi.fn(),
      }),
    ).toBe("2026.722.0");
  });

  it("uses a pre-resolved stamped build version verbatim", () => {
    expect(
      resolveServerVersion({
        buildVersion: "2026.725.0-canary.2",
        packageVersion: "0.3.1",
        gitDescribeCommand: () => {
          throw new Error("no git");
        },
        debugLog: vi.fn(),
      }),
    ).toBe("2026.725.0-canary.2");
  });

  it("keeps the live git-derived version even when a build version is stamped", () => {
    expect(
      resolveServerVersion({
        // A stamped version is only a fallback: a real checkout's git describe wins.
        buildVersion: "v2020.1.1-0-g0000000",
        packageVersion: "0.3.1",
        gitDescribeCommand: () => "v2026.626.0-58-g518fc71ce\n",
        debugLog: vi.fn(),
      }),
    ).toBe("2026.626.0+58.git.518fc71ce");
  });

  it("skips git metadata probing for packaged installs under node_modules", () => {
    const debugLog = vi.fn();

    expect(
      resolveServerVersion({
        buildCommit: "0123456789abcdef0123456789abcdef01234567",
        packageVersion: "2026.707.0-canary.12",
        debugLog,
        packageRoot: "/tmp/npm/_npx/example/node_modules/@paperclipai/server",
      }),
    ).toBe("2026.707.0-canary.12");

    expect(debugLog).toHaveBeenCalledWith(
      { reason: "packaged_install" },
      "falling back to package version for server version",
    );
  });

  it("uses git metadata for source checkouts whose path contains node_modules", () => {
    const debugLog = vi.fn();
    const gitDescribeCommand = vi.fn(() => "v2026.626.0-58-g518fc71ce\n");

    expect(
      resolveServerVersion({
        buildCommit: null,
        packageVersion: "2026.707.0-canary.12",
        debugLog,
        gitDescribeCommand,
        packageRoot: "/tmp/node_modules/source/paperclip/server",
        pathExists: (path) => path === "/tmp/node_modules/source/paperclip/.git",
        realpath: (path) => path,
      }),
    ).toBe("2026.626.0+58.git.518fc71ce");

    expect(gitDescribeCommand).toHaveBeenCalledOnce();
    expect(debugLog).not.toHaveBeenCalled();
  });

  it("keeps fallback diagnostics quiet by default", () => {
    const previousDebugFlag = process.env.PAPERCLIP_DEBUG_VERSION_RESOLUTION;
    delete process.env.PAPERCLIP_DEBUG_VERSION_RESOLUTION;
    const consoleDebug = vi.spyOn(console, "debug").mockImplementation(() => {});

    try {
      expect(
        resolveServerVersion({
          buildCommit: null,
          packageVersion: "2026.706.0",
          gitDescribeCommand: () => {
            throw new Error("fatal: not a git repository");
          },
        }),
      ).toBe("2026.706.0");

      expect(consoleDebug).not.toHaveBeenCalled();
    } finally {
      consoleDebug.mockRestore();
      if (previousDebugFlag === undefined) {
        delete process.env.PAPERCLIP_DEBUG_VERSION_RESOLUTION;
      } else {
        process.env.PAPERCLIP_DEBUG_VERSION_RESOLUTION = previousDebugFlag;
      }
    }
  });
});
