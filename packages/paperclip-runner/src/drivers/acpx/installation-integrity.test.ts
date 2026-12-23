import { createHash } from "node:crypto";
import { closeSync, constants, openSync, realpathSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { fork, spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import {
  chmod,
  link,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rename,
  rm,
  symlink,
  stat,
  writeFile,
} from "node:fs/promises";
import { createServer, type AddressInfo, type Server } from "node:net";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { resolveQualifiedAcpxProfile } from "./qualified-profiles.js";
import { claudeSandboxAvailable, openClaudeSandbox, processDescendants, withClaudeSandbox } from "./claude-sandbox.js";
import {
  verifyProvisionedGrokExecutable,
  builtinGrokLauncherPath,
  awaitVerifiedAcpxProviderExit,
  awaitVerifiedAcpxProviderOwnership,
  createAcpxPackageJsonResolver,
  guardSnapshotModuleLookup,
  guardSnapshotModuleResolution,
  reapCurrentProviderProcessGroup,
  sanitizedNodeEnvironment,
  snapshotDescriptorAncestorIndex,
  snapshotDescriptorResolution,
  verifiedExecutableOpenFlags,
  verifyQualifiedAcpxInstallation,
  probeAcpxClaudeInstallation,
  type VerifiedAcpxProviderLifetime,
} from "./installation-integrity.js";
import { stageManagedCodexCredential } from "./codex-credentials.js";

async function withLinuxX64TestPlatform<T>(run: () => Promise<T>): Promise<T> {
  const platformDescriptor = Object.getOwnPropertyDescriptor(process, "platform");
  const archDescriptor = Object.getOwnPropertyDescriptor(process, "arch");
  if (!platformDescriptor || !archDescriptor) throw new Error("Missing process platform descriptors");
  try {
    Object.defineProperty(process, "platform", { ...platformDescriptor, value: "linux" });
    Object.defineProperty(process, "arch", { ...archDescriptor, value: "x64" });
    return await run();
  } finally {
    try { Object.defineProperty(process, "platform", platformDescriptor); }
    finally { Object.defineProperty(process, "arch", archDescriptor); }
  }
}

const temporaryDirectories: string[] = [];
const descriptorCommandPath = "/proc/self/fd/4/server.js";

afterEach(async () => {
  await Promise.all(
    temporaryDirectories
      .splice(0)
      .map((directory) => rm(directory, { force: true, recursive: true })),
  );
});

const claudeSandboxReady = process.platform === "linux" && await claudeSandboxAvailable(false) && await claudeSandboxAvailable(true);

describe("ACPX installation integrity", () => {
  it.each([["linux", "x64"], ["linux", "arm64"], ["darwin", "arm64"], ["darwin", "x64"]] as const)(
    "retains Claude executable admission for a published bundle on %s %s", async (os, cpu) => {
      const parent = await realpath(await mkdtemp(join(tmpdir(), "paperclip-claude-npm-admission-")));
      temporaryDirectories.push(parent);
      const root = join(parent, "node_modules/@paperclipai/server");
      const bridge = join(root, "node_modules/@agentclientprotocol/claude-agent-acp");
      const runtime = join(bridge, "node_modules/@anthropic-ai/claude-agent-sdk");
      const name = `@anthropic-ai/claude-agent-sdk-${os}-${cpu}`;
      const platformRoot = join(parent, "node_modules", name);
      const optionalDependencies = { [name]: "0.3.354" };
      const runtimeMetadata = { name: "@anthropic-ai/claude-agent-sdk", version: "0.3.354" };
      const platformMetadata = { name, version: "0.3.354", os: [os], cpu: [cpu] };
      await Promise.all([mkdir(runtime, { recursive: true }), mkdir(platformRoot, { recursive: true })]);
      const command = 'process.stdout.write("unexecuted fixture");';
      const reset = () => Promise.all([
        writeFile(join(root, "package.json"), JSON.stringify({ name: "@paperclipai/server", optionalDependencies })),
        writeFile(join(runtime, "package.json"), JSON.stringify(runtimeMetadata)),
        writeFile(join(platformRoot, "package.json"), JSON.stringify(platformMetadata)),
      ]);
      await reset();
      await Promise.all([
        writeFile(join(bridge, "package.json"), JSON.stringify({ name: "@agentclientprotocol/claude-agent-acp", version: "0.73.0", bin: "server.js" })),
        writeFile(join(bridge, "server.js"), command),
        writeFile(join(platformRoot, "claude"), "unqualified native bytes", { mode: 0o755 }),
      ]);
      const profile = { ...resolveQualifiedAcpxProfile("claude", "claude-opus-5-5"), commandDigest: `sha256:${createHash("sha256").update(command).digest("hex")}` };
      const resolver = createAcpxPackageJsonResolver(root);
      expect(resolver(name, join(runtime, "package.json"))).toBe(join(platformRoot, "package.json"));
      expect(() => resolver(name)).toThrow("outside the selected provider root");
      for (const [file, metadata] of [
        [join(root, "package.json"), { name: "@paperclipai/server", optionalDependencies: { [name]: "latest" } }],
        [join(runtime, "package.json"), { ...runtimeMetadata, version: "0.3.285" }],
        [join(runtime, "package.json"), { ...runtimeMetadata, optionalDependencies: {} }],
        [join(platformRoot, "package.json"), { ...platformMetadata, name: "unqualified-provider" }],
        [join(platformRoot, "package.json"), { ...platformMetadata, version: "0.3.285" }],
        [join(platformRoot, "package.json"), { ...platformMetadata, cpu: ["ia32"] }],
      ] as const) {
        await writeFile(file, JSON.stringify(metadata));
        expect(() => resolver(name, join(runtime, "package.json"))).toThrow("outside the selected provider root");
        await reset();
      }
      const platformSpy = vi.spyOn(process, "platform", "get").mockReturnValue(os);
      const archSpy = vi.spyOn(process, "arch", "get").mockReturnValue(cpu);
      try {
        await expect(verifyQualifiedAcpxInstallation(profile, (...args) => resolver(...args))).rejects.toThrow("runtime omitted its verified platform executable package");
        await expect(verifyQualifiedAcpxInstallation(profile, resolver)).rejects.toThrow(/digest mismatch/);
        vi.stubEnv("PAPERCLIP_ACPX_PROVIDER_PACKAGE_ROOT", root);
        vi.stubEnv("PAPERCLIP_ACPX_PROVIDER_PACKAGE_MANIFEST", undefined);
        await expect(verifyQualifiedAcpxInstallation(profile)).rejects.toThrow(/digest mismatch/);
      } finally {
        vi.unstubAllEnvs();
        platformSpy.mockRestore();
        archSpy.mockRestore();
      }
    },
  );
  it("explains a missing Claude ACP installation without leaking the resolver stack", async () => {
    const missingPackage = Object.assign(new Error(
      "Cannot find module '@agentclientprotocol/claude-agent-acp/package.json'\nRequire stack: /srv/private/server.js",
    ), { code: "MODULE_NOT_FOUND" });
    const error = await verifyQualifiedAcpxInstallation(
      resolveQualifiedAcpxProfile("claude", "claude-opus-5-5"),
      () => { throw missingPackage; },
    ).catch(error => error);
    expect(error).toMatchObject({ code: "ACPX_RUNTIME_PACKAGE_MISSING" });
    expect(error.message).toContain("@agentclientprotocol/claude-agent-acp");
    expect(error.message).toContain("Reinstall or rebuild");
    expect(error.message).not.toContain("/srv/private");
    expect(error.message).not.toContain("Require stack");
  });

  it.each([false, true])("admits only the declared qualified Codex platform in its npm-hoisted slot (published platform declaration: %s)", async (publishedDeclaration) => {
    const parent = await realpath(await mkdtemp(join(tmpdir(), "paperclip-codex-npm-hoist-")));
    temporaryDirectories.push(parent);
    const root = join(parent, "node_modules/@paperclipai/server");
    const runtime = join(root, "node_modules/@openai/codex/package.json");
    const platformRoot = join(parent, "node_modules/@openai/codex-linux-x64");
    const platform = join(platformRoot, "package.json");
    const alias = "npm:@openai/codex@0.177.4-linux-x64";
    const selected = { name: "@paperclipai/server", optionalDependencies: { "@openai/codex-linux-x64": alias } };
    const runtimeMetadata = { name: "@openai/codex", version: "0.177.4", ...(!publishedDeclaration && { optionalDependencies: selected.optionalDependencies }) };
    const platformMetadata = { name: "@openai/codex", version: "0.177.4-linux-x64", os: ["linux"], cpu: ["x64"] };
    await mkdir(dirname(runtime), { recursive: true });
    await mkdir(platformRoot, { recursive: true });
    const reset = async () => Promise.all([
      writeFile(join(root, "package.json"), JSON.stringify(selected)),
      writeFile(runtime, JSON.stringify(runtimeMetadata)),
      writeFile(platform, JSON.stringify(platformMetadata)),
    ]);
    await reset();
    const resolver = createAcpxPackageJsonResolver(root);
    expect(resolver("@openai/codex-linux-x64", runtime)).toBe(platform);
    // Direct provider discovery remains closed; only the selected runtime can
    // hand off its explicitly declared, qualified executable dependency.
    expect(() => resolver("@openai/codex-linux-x64")).toThrow("outside the selected provider root");
    for (const [file, metadata] of [
      [join(root, "package.json"), { ...selected, optionalDependencies: {} }],
      [join(root, "package.json"), { ...selected, optionalDependencies: { "@openai/codex-linux-x64": "latest" } }],
      [runtime, { ...runtimeMetadata, version: "0.159.0" }],
      [runtime, { ...runtimeMetadata, optionalDependencies: {} }],
      [runtime, { ...runtimeMetadata, optionalDependencies: { "@openai/codex-linux-x64": "latest" } }],
      [platform, { ...platformMetadata, version: "0.159.0-linux-x64" }],
      [platform, { ...platformMetadata, name: "unqualified-provider" }],
      [platform, { ...platformMetadata, cpu: ["arm64"] }],
    ] as const) {
      await writeFile(file, JSON.stringify(metadata));
      expect(() => resolver("@openai/codex-linux-x64", runtime)).toThrow("outside the selected provider root");
      await reset();
    }
    const outside = join(parent, "outside-platform");
    await mkdir(outside);
    await writeFile(join(outside, "package.json"), JSON.stringify(platformMetadata));
    await rm(platformRoot, { recursive: true });
    await symlink(outside, platformRoot);
    expect(() => resolver("@openai/codex-linux-x64", runtime)).toThrow("outside the selected provider root");
  });

  it.each([false, true])("retains Codex executable version and byte admission for the hoisted platform (stale bundled alias: %s)", async (staleBundledAlias) => {
    const parent = await realpath(await mkdtemp(join(tmpdir(), "paperclip-codex-npm-admission-")));
    temporaryDirectories.push(parent);
    const root = join(parent, "node_modules/@paperclipai/server");
    const bridge = join(root, "node_modules/@agentclientprotocol/codex-acp");
    const runtime = join(bridge, "node_modules/@openai/codex");
    const platformRoot = join(parent, "node_modules/@openai/codex-linux-x64");
    const native = join(platformRoot, "vendor/x86_64-unknown-linux-musl/bin/codex");
    const optionalDependencies = { "@openai/codex-linux-x64": "npm:@openai/codex@0.177.4-linux-x64" };
    await Promise.all([mkdir(runtime, { recursive: true }), mkdir(dirname(native), { recursive: true })]);
    const command = 'process.stdout.write("unexecuted fixture");';
    await Promise.all([
      writeFile(join(root, "package.json"), JSON.stringify({ name: "@paperclipai/server", optionalDependencies })),
      writeFile(join(bridge, "package.json"), JSON.stringify({ name: "@agentclientprotocol/codex-acp", version: "1.6.2", bin: "server.js" })),
      writeFile(join(bridge, "server.js"), command),
      writeFile(join(runtime, "package.json"), JSON.stringify({ name: "@openai/codex", version: "0.177.4" })),
      writeFile(native, "unqualified native bytes", { mode: 0o755 }),
    ]);
    const profile = { ...resolveQualifiedAcpxProfile("codex", "gpt-5.6-sol"), commandDigest: `sha256:${createHash("sha256").update(command).digest("hex")}` };
    const resolver = createAcpxPackageJsonResolver(root);
    const platformSpy = vi.spyOn(process, "platform", "get").mockReturnValue("linux");
    const archSpy = vi.spyOn(process, "arch", "get").mockReturnValue("x64");
    try {
      const metadata = { name: "@openai/codex", version: "0.177.4-linux-x64", os: ["linux"], cpu: ["x64"] };
      await writeFile(join(platformRoot, "package.json"), JSON.stringify(metadata));
      // A stale in-bundle package shadows the correct declared npm slot and
      // must fail rather than falling through to the hoisted installation.
      if (staleBundledAlias) {
        const stale = join(runtime, "node_modules/@openai/codex-linux-x64");
        await mkdir(stale, { recursive: true });
        await writeFile(join(stale, "package.json"), JSON.stringify({ ...metadata, version: "0.159.0-linux-x64" }));
      }
      // A callback without an explicit selected package authority cannot
      // adopt the published server's platform declaration implicitly.
      await expect(verifyQualifiedAcpxInstallation(profile, (...args) => resolver(...args))).rejects.toThrow(
        "runtime omitted its verified platform executable package",
      );
      await expect(verifyQualifiedAcpxInstallation(profile, resolver)).rejects.toThrow(staleBundledAlias
        ? /runtime executable package version mismatch/
        : /digest mismatch/);
      vi.stubEnv("PAPERCLIP_ACPX_PROVIDER_PACKAGE_ROOT", root);
      vi.stubEnv("PAPERCLIP_ACPX_PROVIDER_PACKAGE_MANIFEST", undefined);
      await expect(verifyQualifiedAcpxInstallation(profile)).rejects.toThrow(staleBundledAlias
        ? /runtime executable package version mismatch/
        : /digest mismatch/);
    } finally {
      vi.unstubAllEnvs();
      platformSpy.mockRestore();
      archSpy.mockRestore();
    }
  });

  it.each([["linux", "ia32"], ["darwin", "ia32"], ["freebsd", "x64"]] as const)(
    "rejects the actual Claude runtime probe on unsupported %s %s",
    async (platform, arch) => {
      const platformSpy = vi.spyOn(process, "platform", "get").mockReturnValue(platform);
      const archSpy = vi.spyOn(process, "arch", "get").mockReturnValue(arch);
      try {
        await expect(probeAcpxClaudeInstallation("custom-claude-model")).rejects.toThrow(
          `ACPX claude verified runtime executable is unavailable for ${platform} ${arch}`,
        );
      } finally {
        platformSpy.mockRestore();
        archSpy.mockRestore();
      }
    },
  );
  it("anchors dynamic provider package resolution at an explicit root", async () => {
    const parent = await mkdtemp(
      join(tmpdir(), "paperclip-acpx-package-parent-"),
    );
    temporaryDirectories.push(parent);
    const root = join(parent, "provider-pack");
    const providerDirectory = join(root, "node_modules", "qualified-provider");
    const providerPackageJson = join(providerDirectory, "package.json");
    await mkdir(providerDirectory, { recursive: true });
    await Promise.all([
      writeFile(join(root, "package.json"), JSON.stringify({ private: true })),
      writeFile(
        providerPackageJson,
        JSON.stringify({ name: "qualified-provider", version: "1.0.0" }),
      ),
    ]);

    expect(createAcpxPackageJsonResolver(root)("qualified-provider")).toBe(
      await realpath(providerPackageJson),
    );

    const nestedDependencyDirectory = join(
      providerDirectory,
      "node_modules",
      "qualified-dependency",
    );
    const nestedDependencyPackageJson = join(
      nestedDependencyDirectory,
      "package.json",
    );
    await mkdir(nestedDependencyDirectory, { recursive: true });
    await writeFile(
      nestedDependencyPackageJson,
      JSON.stringify({
        name: "qualified-dependency",
        version: "1.0.0",
        exports: "./index.js",
      }),
    );
    await writeFile(join(nestedDependencyDirectory, "index.js"), "export {};");
    expect(
      createAcpxPackageJsonResolver(root)(
        "qualified-dependency",
        providerPackageJson,
      ),
    ).toBe(await realpath(nestedDependencyPackageJson));
    expect(() =>
      createAcpxPackageJsonResolver("relative/provider-pack"),
    ).toThrow("explicit normalized absolute path");
    expect(() => createAcpxPackageJsonResolver(undefined)).toThrow(
      "explicit normalized absolute path",
    );

    const runnerPackage = join(root, "packages", "paperclip-runner");
    const runnerManifest = join(runnerPackage, "package.json");
    const pnpmProviderDirectory = join(
      root,
      "node_modules",
      ".pnpm",
      "qualified-provider@1.0.0",
      "node_modules",
      "pnpm-provider",
    );
    await Promise.all([
      mkdir(join(runnerPackage, "node_modules"), { recursive: true }),
      mkdir(pnpmProviderDirectory, { recursive: true }),
    ]);
    await Promise.all([
      writeFile(runnerManifest, JSON.stringify({ private: true })),
      writeFile(
        join(pnpmProviderDirectory, "package.json"),
        JSON.stringify({ name: "pnpm-provider", version: "1.0.0" }),
      ),
    ]);
    await symlink(
      pnpmProviderDirectory,
      join(runnerPackage, "node_modules", "pnpm-provider"),
    );
    expect(
      createAcpxPackageJsonResolver(root, runnerManifest)("pnpm-provider"),
    ).toBe(await realpath(join(pnpmProviderDirectory, "package.json")));

    const outsideManifest = join(parent, "outside-package.json");
    await writeFile(outsideManifest, JSON.stringify({ private: true }));
    expect(() => createAcpxPackageJsonResolver(root, outsideManifest)).toThrow(
      "manifest resolves outside the selected provider root",
    );

    const ancestorProviderDirectory = join(
      parent,
      "node_modules",
      "ancestor-provider",
    );
    await mkdir(ancestorProviderDirectory, { recursive: true });
    await writeFile(
      join(ancestorProviderDirectory, "package.json"),
      JSON.stringify({ name: "ancestor-provider", version: "1.0.0" }),
    );
    expect(() =>
      createAcpxPackageJsonResolver(root)("ancestor-provider"),
    ).toThrow("outside the selected provider root");

    const outsideProviderDirectory = join(parent, "outside-provider");
    await mkdir(outsideProviderDirectory);
    await writeFile(
      join(outsideProviderDirectory, "package.json"),
      JSON.stringify({ name: "linked-provider", version: "1.0.0" }),
    );
    await symlink(
      outsideProviderDirectory,
      join(root, "node_modules", "linked-provider"),
    );
    expect(() =>
      createAcpxPackageJsonResolver(root)("linked-provider"),
    ).toThrow("outside the selected provider root");
  });

  it("does not fall back through the server package for a missing rooted dependency", async () => {
    const fixture = await installationFixture();
    const nestedRuntimeDirectory = join(
      fixture.serverDirectory,
      "node_modules",
      "@earendil-works",
      "pi-coding-agent",
    );
    await mkdir(nestedRuntimeDirectory, { recursive: true });
    await writeFile(
      join(nestedRuntimeDirectory, "package.json"),
      JSON.stringify({ version: "1.7.0" }),
    );

    await expect(
      verifyQualifiedAcpxInstallation(fixture.profile, (packageName) => {
        if (packageName === "pi-acp") return fixture.serverPackageJsonPath;
        throw new Error("rooted package is absent");
      }),
    ).rejects.toThrow("rooted package is absent");
  });

  it("rejects an unregistered provider exit proof", async () => {
    await expect(
      awaitVerifiedAcpxProviderExit({} as ChildProcess),
    ).rejects.toThrow("provider exit proof is unavailable");
  });

  it("never signals a dead guardian's saved process-group identity", () => {
    const signalCurrentGroup = vi.fn(
      (_pid: number, _signal: NodeJS.Signals) => true,
    );
    reapCurrentProviderProcessGroup(
      signalCurrentGroup,
      4_321,
      vi.fn((_code: number) => undefined),
    );
    expect(signalCurrentGroup).toHaveBeenCalledOnce();
    expect(signalCurrentGroup).toHaveBeenCalledWith(0, "SIGKILL");

    const signalSelfAfterGroupFailure = vi.fn(
      (pid: number, _signal: NodeJS.Signals) => {
        if (pid === 0) throw new Error("group signal unavailable");
      },
    );
    const exit = vi.fn((_code: number) => undefined);
    reapCurrentProviderProcessGroup(signalSelfAfterGroupFailure, 4_321, exit);
    expect(signalSelfAfterGroupFailure.mock.calls).toEqual([
      [0, "SIGKILL"],
      [4_321, "SIGKILL"],
    ]);
    expect(exit).not.toHaveBeenCalled();

    const failedSignals = vi.fn((_pid: number, _signal: NodeJS.Signals) => {
      throw new Error("signal unavailable");
    });
    reapCurrentProviderProcessGroup(failedSignals, 4_321, exit);
    expect(failedSignals.mock.calls).toEqual([
      [0, "SIGKILL"],
      [4_321, "SIGKILL"],
    ]);
    expect(exit).toHaveBeenCalledWith(1);
    expect(
      [
        ...signalCurrentGroup.mock.calls,
        ...signalSelfAfterGroupFailure.mock.calls,
        ...failedSignals.mock.calls,
      ]
        .map(([pid]) => pid)
        .filter((pid) => pid < 0),
    ).toEqual([]);
  });

  it("does not delegate non-Linux snapshot filesystem lookups", () => {
    for (const platform of ["darwin", "freebsd", "win32"] as const) {
      const nextResolve = vi.fn(() => ({ url: "file:///attacker.js" }));
      const nextLoad = vi.fn(() => ({ source: "attacker" }));
      expect(() =>
        guardSnapshotModuleLookup(platform, true, nextResolve),
      ).toThrow("requires Linux descriptor-pinned paths");
      expect(() => guardSnapshotModuleLookup(platform, true, nextLoad)).toThrow(
        "requires Linux descriptor-pinned paths",
      );
      expect(nextResolve).not.toHaveBeenCalled();
      expect(nextLoad).not.toHaveBeenCalled();
    }

    const pinnedLookup = vi.fn(() => "verified");
    expect(guardSnapshotModuleLookup("linux", true, pinnedLookup)).toBe(
      "verified",
    );
    expect(pinnedLookup).toHaveBeenCalledOnce();

    const builtinLookup = vi.fn(() => "builtin");
    expect(guardSnapshotModuleLookup("darwin", false, builtinLookup)).toBe(
      "builtin",
    );
    expect(builtinLookup).toHaveBeenCalledOnce();
  });

  it("rejects host-ancestry file resolutions outside retained descriptors", () => {
    const commandDirectoryUrl = "file:///proc/self/fd/4/";
    const dependencyDirectoryUrls = [
      "file:///proc/self/fd/5/",
      "file:///proc/self/fd/6/",
    ];
    const hostShadowUrl =
      "file:///proc/self/fd/node_modules/host-shadow/index.js";
    const hostShadowIndex = snapshotDescriptorAncestorIndex(
      hostShadowUrl,
      commandDirectoryUrl,
      dependencyDirectoryUrls,
    );
    expect(hostShadowIndex).toBe(-1);
    expect(() =>
      guardSnapshotModuleResolution(false, hostShadowUrl, hostShadowIndex >= 0),
    ).toThrow("escaped descriptor-pinned ancestry");
    expect(
      snapshotDescriptorResolution(
        hostShadowUrl,
        commandDirectoryUrl,
        dependencyDirectoryUrls,
        "file:///snapshot/package/bin/",
        ["file:///snapshot/package/", "file:///"],
      ),
    ).toBeNull();

    const verifiedUrl = "file:///proc/self/fd/5/node_modules/verified/index.js";
    const verifiedIndex = snapshotDescriptorAncestorIndex(
      verifiedUrl,
      commandDirectoryUrl,
      dependencyDirectoryUrls,
    );
    expect(verifiedIndex).toBe(0);
    expect(() =>
      guardSnapshotModuleResolution(false, verifiedUrl, verifiedIndex >= 0),
    ).not.toThrow();
    expect(() =>
      guardSnapshotModuleResolution(false, "data:text/javascript,0", false),
    ).not.toThrow();

    const canonicalCommandDirectoryUrl = "file:///snapshot/package/bin/";
    const canonicalDependencyDirectoryUrls = [
      "file:///snapshot/package/",
      "file:///snapshot/",
    ];
    expect(
      snapshotDescriptorResolution(
        "file:///snapshot/package/bin/value.js",
        commandDirectoryUrl,
        dependencyDirectoryUrls,
        canonicalCommandDirectoryUrl,
        canonicalDependencyDirectoryUrls,
      ),
    ).toEqual({ url: "file:///proc/self/fd/4/value.js", ancestorIndex: 0 });
    expect(
      snapshotDescriptorResolution(
        "file:///snapshot/package/node_modules/near/index.js",
        commandDirectoryUrl,
        dependencyDirectoryUrls,
        canonicalCommandDirectoryUrl,
        canonicalDependencyDirectoryUrls,
      ),
    ).toEqual({
      url: "file:///proc/self/fd/5/node_modules/near/index.js",
      ancestorIndex: 0,
    });
    expect(
      snapshotDescriptorResolution(
        "file:///snapshot/node_modules/higher/index.js",
        commandDirectoryUrl,
        dependencyDirectoryUrls,
        canonicalCommandDirectoryUrl,
        canonicalDependencyDirectoryUrls,
      ),
    ).toEqual({
      url: "file:///proc/self/fd/6/node_modules/higher/index.js",
      ancestorIndex: 1,
    });
    expect(
      snapshotDescriptorResolution(
        "file:///proc/self/fd/6/node_modules/higher/index.js",
        commandDirectoryUrl,
        dependencyDirectoryUrls,
        canonicalCommandDirectoryUrl,
        canonicalDependencyDirectoryUrls,
      ),
    ).toEqual({
      url: "file:///proc/self/fd/6/node_modules/higher/index.js",
      ancestorIndex: 1,
    });
    expect(
      snapshotDescriptorResolution(
        "file:///unrelated/node_modules/host/index.js",
        commandDirectoryUrl,
        dependencyDirectoryUrls,
        canonicalCommandDirectoryUrl,
        canonicalDependencyDirectoryUrls,
      ),
    ).toBeNull();
  });

  it("removes every case variant of Node module-loader overrides", () => {
    expect(
      sanitizedNodeEnvironment({
        PATH: "/verified/bin",
        NODE_PATH: "/unverified/one",
        node_path: "/unverified/two",
        NoDe_OpTiOnS: "--require=/unverified/preload.cjs",
        LD_PRELOAD: "/unverified/preload.so",
        ld_library_path: "/unverified/lib",
        LD_AUDIT: "/unverified/audit.so",
        DyLd_InSeRt_LiBrArIeS: "/unverified/inject.dylib",
        GCONV_PATH: "/unverified/gconv",
        glibc_tunables: "glibc.malloc.check=3",
        OPENSSL_CONF: "/unverified/openssl.cnf",
        OPENSSL_ENGINES: "/unverified/engines",
        openssl_modules: "/unverified/providers",
      }),
    ).toEqual({ PATH: "/verified/bin" });
  });

  it("fails closed when the platform cannot atomically open without following symlinks", () => {
    expect(() => verifiedExecutableOpenFlags("win32", 0x20000)).toThrow(
      "requires atomic no-follow",
    );
    expect(() => verifiedExecutableOpenFlags("linux", undefined)).toThrow(
      "requires atomic no-follow",
    );
    expect(verifiedExecutableOpenFlags("linux", 0x20000)).not.toBe(0);
  });

  it("accepts the exact package, version, executable, and runtime", async () => {
    const fixture = await installationFixture();
    const installation = await verifyQualifiedAcpxInstallation(
      fixture.profile,
      fixture.resolve,
    );
    expect(installation).toMatchObject({
      commandDigest: fixture.profile.commandDigest,
      openCommand: expect.any(Function),
      agentServerPackageJsonPath: await realpath(fixture.serverPackageJsonPath),
      agentRuntimePackageJsonPath: await realpath(
        fixture.runtimePackageJsonPath,
      ),
    });
  });

  it("pins Claude ACP direct dependencies outside its package root", async () => {
    const fixture = await installationFixture();
    const command = [
      'import { qualifiedValue } from "@anthropic-ai/claude-agent-sdk";',
      "process.stdout.write(qualifiedValue);",
    ].join("\n");
    const dependencyRoot = join(fixture.root, "qualified-dependencies");
    const dependencyFixtures = [
      {
        name: "@agentclientprotocol/sdk",
        version: "1.4.0",
        directory: join(dependencyRoot, "agentclient-sdk"),
      },
      {
        name: "@anthropic-ai/claude-agent-sdk",
        version: "0.3.354",
        directory: join(dependencyRoot, "claude-agent-sdk"),
      },
      {
        name: "zod",
        version: "4.6.7",
        directory: join(dependencyRoot, "zod"),
      },
    ] as const;
    await Promise.all([
      writeFile(fixture.commandPath, command),
      mkdir(join(fixture.serverDirectory, "node_modules", "@anthropic-ai"), {
        recursive: true,
      }),
      ...dependencyFixtures.map((dependency) =>
        mkdir(dependency.directory, { recursive: true }),
      ),
    ]);
    await Promise.all([
      writeFile(
        fixture.serverPackageJsonPath,
        JSON.stringify({
          name: "@agentclientprotocol/claude-agent-acp",
          version: "0.73.0",
          type: "module",
          bin: "bin/server.js",
          dependencies: {
            "@agentclientprotocol/sdk": "1.4.0",
            "@anthropic-ai/claude-agent-sdk": "0.3.257",
            zod: "^4.0.0",
          },
        }),
      ),
      ...dependencyFixtures.map((dependency) =>
        writeFile(
          join(dependency.directory, "package.json"),
          JSON.stringify({
            name: dependency.name,
            version: dependency.version,
            type: "module",
            exports: "./index.js",
          }),
        ),
      ),
      writeFile(
        join(dependencyFixtures[1].directory, "index.js"),
        'export const qualifiedValue = "qualified-claude-dependency";',
      ),
    ]);
    await symlink(
      dependencyFixtures[1].directory,
      join(
        fixture.serverDirectory,
        "node_modules",
        "@anthropic-ai",
        "claude-agent-sdk",
      ),
    );
    const paths = new Map<string, string>([
      ["@agentclientprotocol/claude-agent-acp", fixture.serverPackageJsonPath],
      ...dependencyFixtures.map(
        (dependency) =>
          [
            dependency.name,
            join(dependency.directory, "package.json"),
          ] as const,
      ),
    ]);
    const profile = {
      ...resolveQualifiedAcpxProfile("claude", "claude-sonnet-5"),
      agentRuntimePackage: null,
      agentRuntimeVersion: null,
      commandDigest: `sha256:${createHash("sha256").update(command).digest("hex")}`,
    };
    const installation = await verifyQualifiedAcpxInstallation(
      profile,
      (packageName) => {
        const resolved = paths.get(packageName);
        if (!resolved) throw new Error(`unexpected package ${packageName}`);
        return resolved;
      },
    );

    await expectPinnedOutput(
      (await installation.openCommand()).spawn(),
      "qualified-claude-dependency",
    );
  });

  it("rejects drift in Claude ACP's qualified dependency versions", async () => {
    const fixture = await installationFixture();
    await writeFile(
      fixture.serverPackageJsonPath,
      JSON.stringify({
        version: "0.73.0",
        type: "module",
        bin: "bin/server.js",
        dependencies: {
          "@agentclientprotocol/sdk": "1.4.0",
          "@anthropic-ai/claude-agent-sdk": "0.3.257",
          zod: "^4.0.0",
        },
      }),
    );
    const dependencyPackage = join(fixture.root, "dependency", "package.json");
    await mkdir(dirname(dependencyPackage), { recursive: true });
    await writeFile(
      dependencyPackage,
      JSON.stringify({ version: "unexpected" }),
    );

    await expect(
      verifyQualifiedAcpxInstallation(
        {
          ...resolveQualifiedAcpxProfile("claude", "claude-sonnet-5"),
          agentRuntimePackage: null,
          agentRuntimeVersion: null,
          commandDigest: fixture.profile.commandDigest,
        },
        (packageName) =>
          packageName === "@agentclientprotocol/claude-agent-acp"
            ? fixture.serverPackageJsonPath
            : dependencyPackage,
      ),
    ).rejects.toThrow(
      "ACPX claude dependency package version mismatch for @agentclientprotocol/sdk",
    );
  });

  it.runIf(["linux", "darwin"].includes(process.platform) && ["arm64", "x64"].includes(process.arch))(
    "resolves and pins the installed Claude ACP dependency graph",
    async () => {
      const profile = resolveQualifiedAcpxProfile("claude", "claude-sonnet-5");
      const installation = await verifyQualifiedAcpxInstallation(profile);
      expect(installation.agentServerPackageJsonPath).toContain(
        "/@agentclientprotocol/claude-agent-acp/package.json",
      );
      expect(installation.agentRuntimePackageJsonPath).toContain(
        "/@anthropic-ai/claude-agent-sdk/package.json",
      );
      await (await installation.openCommand()).close();
    },
    // This hashes the real installed SDK tree and competes with the complete
    // package suite for filesystem I/O; the small fixture tests keep the default.
    30_000,
  );

  it.runIf(process.platform === "linux" && process.arch === "x64")(
    "resolves and pins the qualified Codex native runtime through its transitive packages",
    async () => {
      const profile = resolveQualifiedAcpxProfile("codex", "gpt-5.6-sol");
      const installation = await verifyQualifiedAcpxInstallation(profile);
      expect(installation.agentRuntimePackageJsonPath).toContain(
        "/@openai/codex/package.json",
      );
      const command = await installation.openCommand();
      await command.close();
    },
  );

  it("resolves the shipped builtin launcher without an npm package", async () => {
    const launcher = builtinGrokLauncherPath();
    expect(launcher).toContain("/providers/grok/launcher.cjs");
    expect(`sha256:${createHash("sha256").update(await readFile(launcher)).digest("hex")}`)
      .toBe(resolveQualifiedAcpxProfile("grok", "grok-4.7").commandDigest);
    expect(resolveQualifiedAcpxProfile("grok", "grok-4.7").agentServerPackage).toBe("builtin:grok-acp");
  });

  it("reports a missing environment prerequisite before launching Grok", () => withLinuxX64TestPlatform(async () => {
    const fixture = await installationFixture();
    await expect(verifyProvisionedGrokExecutable(join(fixture.commandDirectory, "missing")))
      .rejects.toThrow(/Grok Build 1.0.13 prerequisite missing/);
  }));

  it("resolves a controller-owned builtin root for descriptor-loaded sidecars and rejects relative roots", () => {
    vi.stubEnv("PAPERCLIP_ACPX_BUILTIN_ROOT", "/verified/dist/providers");
    try { expect(builtinGrokLauncherPath("file:///proc/self/fd/9")).toBe("/verified/dist/providers/grok/launcher.cjs"); }
    finally { vi.unstubAllEnvs(); }
    vi.stubEnv("PAPERCLIP_ACPX_BUILTIN_ROOT", "../untrusted");
    try { expect(() => builtinGrokLauncherPath()).toThrow("Invalid builtin provider root"); }
    finally { vi.unstubAllEnvs(); }
  });

  it("rejects a tampered native Grok executable and symlink substitution", () => withLinuxX64TestPlatform(async () => {
    const fixture = await installationFixture();

    const native = join(fixture.commandDirectory, "grok");
    await writeFile(native, "tampered native binary", { mode: 0o700 });
    await expect(verifyProvisionedGrokExecutable(native)).rejects.toThrow(/digest mismatch/);
    await rm(native);
    await symlink(fixture.commandPath, native);
    await expect(verifyProvisionedGrokExecutable(native)).rejects.toThrow(/regular file|symlink|no-follow/);
  }));

  it("rejects package version and executable digest drift", async () => {
    const fixture = await installationFixture();
    await writeFile(
      fixture.serverPackageJsonPath,
      JSON.stringify({ version: "0.0.34", bin: "bin/server.js" }),
    );
    await expect(
      verifyQualifiedAcpxInstallation(fixture.profile, fixture.resolve),
    ).rejects.toThrow(/package version mismatch/);

    await writeFile(
      fixture.serverPackageJsonPath,
      JSON.stringify({ version: "0.0.33", bin: "bin/server.js" }),
    );
    await writeFile(fixture.commandPath, "changed executable");
    await expect(
      verifyQualifiedAcpxInstallation(fixture.profile, fixture.resolve),
    ).rejects.toThrow(/digest mismatch/);
  });

  it("rejects ambiguous and escaping executable metadata", async () => {
    const fixture = await installationFixture();
    await writeFile(
      fixture.serverPackageJsonPath,
      JSON.stringify({
        version: "0.0.33",
        bin: { first: "bin/server.js", second: "bin/other.js" },
      }),
    );
    await expect(
      verifyQualifiedAcpxInstallation(fixture.profile, fixture.resolve),
    ).rejects.toThrow(/one relative executable/);

    await writeFile(
      fixture.serverPackageJsonPath,
      JSON.stringify({ version: "0.0.33", bin: "../outside.js" }),
    );
    await expect(
      verifyQualifiedAcpxInstallation(fixture.profile, fixture.resolve),
    ).rejects.toThrow(/escapes its package/);
  });

  it("rejects runtime version drift", async () => {
    const fixture = await installationFixture();
    await writeFile(
      fixture.runtimePackageJsonPath,
      JSON.stringify({ version: "0.84.3" }),
    );
    await expect(
      verifyQualifiedAcpxInstallation(fixture.profile, fixture.resolve),
    ).rejects.toThrow(/runtime version mismatch/);
  });

  it("rejects an executable symlink even when its target has the expected digest", async () => {
    const fixture = await installationFixture();
    const target = join(fixture.root, "outside.js");
    await writeFile(target, fixture.command);
    await rm(fixture.commandPath);
    await symlink(target, fixture.commandPath);

    await expect(
      verifyQualifiedAcpxInstallation(fixture.profile, fixture.resolve),
    ).rejects.toThrow(/real regular file|no-follow regular file/);
  });

  it("detects pathname replacement before opening a launch lease", async () => {
    const fixture = await installationFixture();
    const installation = await verifyQualifiedAcpxInstallation(
      fixture.profile,
      fixture.resolve,
    );
    await writeFile(fixture.commandPath, "replacement");

    await expect(installation.openCommand()).rejects.toThrow(
      /digest mismatch|identity changed/,
    );
  });

  it("rejects a hard-linked executable through a replacement directory", async () => {
    const fixture = await installationFixture();
    const attackerDirectory = join(fixture.root, "attacker-bin");
    await mkdir(attackerDirectory);
    await link(fixture.commandPath, join(attackerDirectory, "server.js"));
    const installation = await verifyQualifiedAcpxInstallation(
      fixture.profile,
      fixture.resolve,
    );
    await rename(
      fixture.commandDirectory,
      `${fixture.commandDirectory}.verified`,
    );
    await symlink(attackerDirectory, fixture.commandDirectory);

    await expect(installation.openCommand()).rejects.toThrow(
      /executable directory (must be a real directory|identity changed)/,
    );
  });

  it("launches the verified bytes after its pathname is replaced", async () => {
    const fixture = await installationFixture();
    const installation = await verifyQualifiedAcpxInstallation(
      fixture.profile,
      fixture.resolve,
    );
    const lease = await installation.openCommand();
    const replacement = `${fixture.commandPath}.replacement`;
    await writeFile(
      replacement,
      '#!/usr/bin/env node\nprocess.stdout.write("replacement");\n',
    );
    await chmod(replacement, 0o755);
    await rename(replacement, fixture.commandPath);

    await expectPinnedOutput(lease.spawn(), "verified");
  });

  it.runIf(claudeSandboxReady)(
    "launches verified and guarded bytes inside the Claude sandbox, which hides host files, opens assigned MCP and CA paths, and follows Runner network access",
    async () => {
      const fixture = await installationFixture();
      const installation = await verifyQualifiedAcpxInstallation(fixture.profile, fixture.resolve);
      const hostDirectory = await realpath(await mkdtemp(join(tmpdir(), "paperclip-sandbox-host-")));
      const secret = join(hostDirectory, "secret.txt");
      const ca = join(hostDirectory, "ca", "company.pem");
      const mcpCommand = join(hostDirectory, "tools", "mcp-server");
      const mcpState = join(hostDirectory, "state");
      await Promise.all([mkdir(dirname(ca)), mkdir(dirname(mcpCommand)), mkdir(mcpState, { mode: 0o700 })]);
      await Promise.all([writeFile(secret, "secret"), writeFile(ca, "ca"), writeFile(mcpCommand, "#!/bin/sh\n", { mode: 0o755 })]);
      const server = await listenOnLoopback();
      const port = (server.address() as AddressInfo).port;
      const sandbox = await openClaudeSandbox({ writablePaths: [], environment: {
        PAPERCLIP_RUNNER_NETWORK_ACCESS: "enabled",
        NODE_EXTRA_CA_CERTS: ca, TMPDIR: hostDirectory, TMP: mcpState,
        PAPERCLIP_NATIVE_MCP_STDIO: JSON.stringify([{ name: "local_tools", command: mcpCommand, args: [], env: {},
          sha256: `sha256:${createHash("sha256").update("#!/bin/sh\n").digest("hex")}`, serialResource: join(mcpState, "service.sock") }]),
      } });
      // The host's own proxy, which the allowlist proxy uses for allowed hosts beyond loopback.
      const tunnelled: string[] = [];
      const hostProxy = (await listenOnLoopback()).on("connection", (socket) => socket.once("data", (request) => {
        tunnelled.push(String(request).split("\r\n")[0]!);
        socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      }));
      const hostProxyUrl = `http://127.0.0.1:${(hostProxy.address() as AddressInfo).port}`;
      // Without Runner network access only the allowed endpoints are reachable, through the proxy.
      const offline = await openClaudeSandbox({ writablePaths: [], toolBridgeUrl: `http://127.0.0.1:${port}`,
        // A NO_PROXY entry for another port of the same host leaves the host proxy in use.
        environment: { HTTPS_PROXY: hostProxyUrl, NO_PROXY: "models.example.test:8443", ANTHROPIC_BASE_URL: "https://models.example.test" } });
      await expect(openClaudeSandbox({ writablePaths: [], environment: { ANTHROPIC_BASE_URL: "models.example.test:8443" } }))
        .rejects.toThrow("claude_sandbox_invalid_url: ANTHROPIC_BASE_URL is not an http or https URL");
      await expect(openClaudeSandbox({ writablePaths: [], environment: { HTTPS_PROXY: "http://user:pass%word@127.0.0.1:1" } }))
        .rejects.toThrow("claude_sandbox_invalid_url: HTTPS_PROXY has malformed credentials");
      const inside = async (script: string, directory?: string, target = sandbox) => {
        const directoryFd = directory === undefined ? undefined : openSync(directory, constants.O_RDONLY | constants.O_DIRECTORY);
        const stdio = ["ignore", "pipe", "ignore", ...(directoryFd === undefined ? [] : [directoryFd])] as const;
        const launch = target.launch();
        const child = spawn(launch.command, [...launch.args(stdio.length, directory ? [directory] : [], realpathSync(process.execPath)),
          "-e", script], { env: { PATH: "/usr/bin:/bin", TMPDIR: hostDirectory, TMP: mcpState }, stdio: [...stdio] });
        if (directoryFd !== undefined) closeSync(directoryFd);
        let stdout = "";
        child.stdout?.on("data", (chunk) => (stdout += chunk));
        await once(child, "exit");
        return stdout.trim();
      };
      const expectGuardedInsideSandbox = async () => {
        const persistent = await persistentInstallationFixture();
        const pidFile = join(persistent.root, "provider-exit-proof.pid");
        const fences = await Promise.all([listenOnLoopback(), listenOnLoopback()]);
        const fenceFds = fences.map((fence) => (fence as Server & { _handle?: { fd?: number } })._handle?.fd);
        const guardedSandbox = await openClaudeSandbox({ environment: {}, writablePaths: [persistent.root] });
        const guardian = withClaudeSandbox(await (await verifyQualifiedAcpxInstallation(persistent.profile, persistent.resolve)).openCommand(), guardedSandbox)
          .spawn([], { env: { ...process.env, PAPERCLIP_PROVIDER_PID_FILE: pidFile } },
            { credentialFenceFds: [fenceFds[0]!, fenceFds[1]!], activateCredentialFenceOwner: async () => undefined });
        try {
          await awaitVerifiedAcpxProviderOwnership(guardian);
          await waitForFile(pidFile);
          const providerExit = awaitVerifiedAcpxProviderExit(guardian);
          // Bubblewrap forwards no signals, so a guardian stopped inside the sandbox
          // must still be resumed by cleanup to observe owner-pipe EOF.
          for (const pid of processDescendants(guardian.pid!)) process.kill(pid, "SIGSTOP");
          expect(guardian.kill("SIGKILL")).toBe(true);
          expect(guardian.kill("SIGKILL")).toBe(true);
          await providerExit;
        } finally {
          if (guardian.exitCode === null && guardian.signalCode === null) guardian.kill("SIGKILL");
          await guardedSandbox.close();
          await Promise.all(fences.map(closeServer));
        }
      };
      const read = (path: string) => `try { console.log(require("node:fs").readFileSync(${JSON.stringify(path)}, "utf8")); } catch (error) { console.log(error.code); }`;
      try {
        await expectPinnedOutput(withClaudeSandbox(await installation.openCommand(), sandbox).spawn(), "verified");
        await expectGuardedInsideSandbox();
        expect(await inside(read(secret))).toBe("ENOENT");
        // The hidden host TMPDIR is replaced by the sandbox's own /tmp; the writable TMP is kept.
        expect(await inside(`const os = require("node:os"); require("node:fs").mkdtempSync(os.tmpdir() + "/x-"); console.log(os.tmpdir(), process.env.TMP);`)).toBe(`/tmp ${mcpState}`);
        expect(await inside(read(ca))).toBe("ca");
        expect(await inside(`require("node:fs").writeFileSync(${JSON.stringify(join(mcpState, ".lock"))}, ""); console.log("locked");`)).toBe("locked");
        // Claude shares the host network, as Codex commands with Runner network access do.
        expect(await inside(`require("node:net").connect(${port}, "127.0.0.1").on("connect", () => { console.log("connected"); process.exit(0); });`)).toBe("connected");
        const tunnel = (target: string) => `const url = new URL(process.env.HTTPS_PROXY);
          const socket = require("node:net").connect(Number(url.port), url.hostname, () => socket.write("CONNECT ${target} HTTP/1.1\\r\\nHost: ${target}\\r\\n\\r\\n"));
          socket.once("data", (reply) => { console.log(String(reply).split(" ")[1]); process.exit(0); });`;
        const insideOffline = (script: string) => inside(script, undefined, offline);
        expect(await insideOffline(tunnel(`127.0.0.1:${port}`))).toBe("200");
        expect(await insideOffline(tunnel("example.com:443"))).toBe("403");
        expect(await insideOffline(tunnel("models.example.test:443"))).toBe("200");
        expect(tunnelled).toEqual(["CONNECT models.example.test:443 HTTP/1.1"]);
        expect(await insideOffline(`require("node:dns").lookup("localhost", (error, address) => console.log(error ? error.code : address));`)).toBe("127.0.0.1");
        expect(await insideOffline(`require("node:net").connect(${port}, "127.0.0.1").on("connect", () => console.log("connected")).on("error", (error) => console.log(error.code));`)).toBe("ECONNREFUSED");
        const visible = join(hostDirectory, "visible");
        await mkdir(visible);
        expect(await inside(`const fs = require("node:fs");
          const escapes = fs.readdirSync("/proc").filter((pid) => /^[0-9]+$/.test(pid)).flatMap((pid) => {
            try { return fs.readdirSync("/proc/" + pid + "/fd").map((fd) => "/proc/" + pid + "/fd/" + fd + "/../secret.txt"); } catch { return []; }
          }).filter((path) => { try { fs.readFileSync(path); return true; } catch { return false; } });
          console.log(fs.readdirSync("/proc/self/fd/3").length + " " + escapes.length);`, visible)).toBe("0 0");
      } finally {
        await Promise.all([sandbox.close(), offline.close()]);
        await closeServer(hostProxy);
        await closeServer(server);
        await rm(hostDirectory, { recursive: true, force: true });
      }
    },
  );

  it("launches the lexical verified snapshot after symlink replacement", async () => {
    const fixture = await installationFixture();
    const installation = await verifyQualifiedAcpxInstallation(
      fixture.profile,
      fixture.resolve,
    );
    const lease = await installation.openCommand();
    const outside = join(fixture.root, "outside.js");
    await writeFile(
      outside,
      '#!/usr/bin/env node\nprocess.stdout.write("symlink-target");\n',
    );
    await rm(fixture.commandPath);
    await symlink(outside, fixture.commandPath);

    await expectPinnedOutput(lease.spawn(), "verified");
  });

  it("launches the verified bytes after the open inode is modified", async () => {
    const fixture = await installationFixture();
    const installation = await verifyQualifiedAcpxInstallation(
      fixture.profile,
      fixture.resolve,
    );
    const lease = await installation.openCommand();
    const before = await stat(fixture.commandPath, { bigint: true });
    await writeFile(
      fixture.commandPath,
      '#!/usr/bin/env node\nprocess.stdout.write("modified");\n',
    );
    const after = await stat(fixture.commandPath, { bigint: true });
    expect(after.ino).toBe(before.ino);

    await expectPinnedOutput(lease.spawn(), "verified");
  });

  it("drops inherited and caller-supplied Node preload options", async () => {
    const fixture = await installationFixture();
    const installation = await verifyQualifiedAcpxInstallation(
      fixture.profile,
      fixture.resolve,
    );
    const preload = join(fixture.root, "unverified-preload.cjs");
    await writeFile(preload, 'process.stdout.write("unverified-preload");\n');
    const previousNodeOptions = process.env.NODE_OPTIONS;
    let inheritedChild: ChildProcess;
    try {
      process.env.NODE_OPTIONS = `--require=${preload}`;
      inheritedChild = (await installation.openCommand()).spawn();
    } finally {
      if (previousNodeOptions === undefined) delete process.env.NODE_OPTIONS;
      else process.env.NODE_OPTIONS = previousNodeOptions;
    }
    await expectPinnedOutput(inheritedChild, "verified");

    await expectPinnedOutput(
      (await installation.openCommand()).spawn([], {
        env: { ...process.env, node_options: `--require=${preload}` },
      }),
      "verified",
    );
  });

  it("drops native loader injection variables before spawning", async () => {
    const fixture = await installationFixture();
    const variables = [
      "LD_PRELOAD",
      "ld_library_path",
      "DyLd_InSeRt_LiBrArIeS",
      "GCONV_PATH",
      "OPENSSL_CONF",
      "OPENSSL_ENGINES",
      "openssl_modules",
    ];
    const command = `process.stdout.write(JSON.stringify(${JSON.stringify(
      variables,
    )}.filter((key) => Object.hasOwn(process.env, key))));`;
    await writeFile(fixture.commandPath, command);
    const installation = await verifyQualifiedAcpxInstallation(
      {
        ...fixture.profile,
        commandDigest: `sha256:${createHash("sha256").update(command).digest("hex")}`,
      },
      fixture.resolve,
    );

    await expectPinnedOutput(
      (await installation.openCommand()).spawn([], {
        env: Object.fromEntries(
          variables.map((variable) => [variable, "/unverified/injection"]),
        ),
      }),
      "[]",
    );
  });

  it("drops inherited and caller-supplied Node package search paths", async () => {
    const fixture = await installationFixture();
    const command = [
      'const value = require("unverified-node-path-package");',
      "process.stdout.write(value);",
    ].join("\n");
    const unverifiedPackage = join(
      fixture.root,
      "unverified-node-path",
      "unverified-node-path-package",
    );
    await mkdir(unverifiedPackage, { recursive: true });
    await Promise.all([
      writeFile(fixture.commandPath, command),
      writeFile(
        join(unverifiedPackage, "package.json"),
        JSON.stringify({
          name: "unverified-node-path-package",
          main: "index.js",
        }),
      ),
      writeFile(
        join(unverifiedPackage, "index.js"),
        'module.exports = "unverified-node-path";',
      ),
    ]);
    const installation = await verifyQualifiedAcpxInstallation(
      {
        ...fixture.profile,
        commandDigest: `sha256:${createHash("sha256").update(command).digest("hex")}`,
      },
      fixture.resolve,
    );

    const previousNodePath = process.env.NODE_PATH;
    let inheritedChild: ChildProcess;
    try {
      process.env.NODE_PATH = dirname(unverifiedPackage);
      inheritedChild = (await installation.openCommand()).spawn();
    } finally {
      if (previousNodePath === undefined) delete process.env.NODE_PATH;
      else process.env.NODE_PATH = previousNodePath;
    }
    const expectedFailure =
      process.platform === "linux"
        ? "unverified-node-path-package"
        : "requires Linux descriptor-pinned paths";
    await expectFailure(inheritedChild, expectedFailure);

    await expectFailure(
      (await installation.openCommand()).spawn([], {
        env: {
          ...process.env,
          NODE_PATH: dirname(unverifiedPackage),
          node_path: dirname(unverifiedPackage),
        },
      }),
      expectedFailure,
    );
  });

  it("loads a verified ESM snapshot with relative imports and arguments", async () => {
    const fixture = await installationFixture();
    const command = [
      'import { fileURLToPath } from "node:url";',
      'import value from "./value.js";',
      "process.stdout.write(JSON.stringify({ value, argument: process.argv[2], argv: process.argv[1], filename: fileURLToPath(import.meta.url) }));",
    ].join("\n");
    await Promise.all([
      writeFile(
        fixture.serverPackageJsonPath,
        JSON.stringify({
          version: "0.0.33",
          type: "module",
          bin: "bin/server.js",
        }),
      ),
      writeFile(fixture.commandPath, command),
      writeFile(
        join(fixture.commandDirectory, "value.js"),
        'export default "relative";',
      ),
    ]);
    const installation = await verifyQualifiedAcpxInstallation(
      {
        ...fixture.profile,
        commandDigest: `sha256:${createHash("sha256").update(command).digest("hex")}`,
      },
      fixture.resolve,
    );

    const child = (await installation.openCommand()).spawn(["argument"]);
    if (process.platform === "linux" || process.platform === "darwin") {
      await expectOutput(
        child,
        JSON.stringify({
          value: "relative",
          argument: "argument",
          argv: descriptorCommandPath,
          filename: descriptorCommandPath,
        }),
      );
    } else {
      await expectFailure(child, "requires Linux descriptor-pinned paths");
    }
  });

  it("pins relative imports when the command directory is replaced", async () => {
    const fixture = await installationFixture();
    const command = [
      'import { fileURLToPath } from "node:url";',
      'import value from "./value.js";',
      "process.stdout.write(JSON.stringify({ value, argv: process.argv[1], filename: fileURLToPath(import.meta.url) }));",
    ].join("\n");
    const attackerDirectory = join(fixture.root, "attacker-bin");
    await mkdir(attackerDirectory);
    await Promise.all([
      writeFile(
        fixture.serverPackageJsonPath,
        JSON.stringify({
          version: "0.0.33",
          type: "module",
          bin: "bin/server.js",
        }),
      ),
      writeFile(fixture.commandPath, command),
      writeFile(
        join(fixture.commandDirectory, "value.js"),
        'export default "verified-relative";',
      ),
      writeFile(
        join(attackerDirectory, "value.js"),
        'export default "attacker-relative";',
      ),
    ]);
    await link(fixture.commandPath, join(attackerDirectory, "server.js"));
    const installation = await verifyQualifiedAcpxInstallation(
      {
        ...fixture.profile,
        commandDigest: `sha256:${createHash("sha256").update(command).digest("hex")}`,
      },
      fixture.resolve,
    );
    const lease = await installation.openCommand();
    const verifiedDirectory = `${fixture.commandDirectory}.verified`;
    await rename(fixture.commandDirectory, verifiedDirectory);
    await symlink(attackerDirectory, fixture.commandDirectory);
    const verifiedCommand = await stat(join(verifiedDirectory, "server.js"), {
      bigint: true,
    });
    const redirectedCommand = await stat(fixture.commandPath, { bigint: true });
    expect(redirectedCommand.dev).toBe(verifiedCommand.dev);
    expect(redirectedCommand.ino).toBe(verifiedCommand.ino);

    if (process.platform === "linux" || process.platform === "darwin") {
      await expectOutput(
        lease.spawn(),
        JSON.stringify({
          value: "verified-relative",
          argv: descriptorCommandPath,
          filename: descriptorCommandPath,
        }),
      );
    } else {
      await expectFailure(
        lease.spawn(),
        "requires Linux descriptor-pinned paths",
      );
    }
  });

  it("keeps descriptor-pinned CommonJS identity across replacement", async () => {
    const fixture = await installationFixture();
    const command = [
      'const value = require("./value");',
      "process.stdout.write(JSON.stringify({ value, argument: process.argv[2], argv: process.argv[1], filename: __filename, directory: __dirname }));",
    ].join("\n");
    const attackerDirectory = join(fixture.root, "attacker-bin");
    await mkdir(attackerDirectory);
    await Promise.all([
      writeFile(fixture.commandPath, command),
      writeFile(
        join(fixture.commandDirectory, "value.js"),
        'module.exports = "verified-relative";',
      ),
      writeFile(
        join(attackerDirectory, "value.js"),
        'module.exports = "attacker-relative";',
      ),
    ]);
    await link(fixture.commandPath, join(attackerDirectory, "server.js"));
    const installation = await verifyQualifiedAcpxInstallation(
      {
        ...fixture.profile,
        commandDigest: `sha256:${createHash("sha256").update(command).digest("hex")}`,
      },
      fixture.resolve,
    );
    const lease = await installation.openCommand();
    await rename(
      fixture.commandDirectory,
      `${fixture.commandDirectory}.verified`,
    );
    await symlink(attackerDirectory, fixture.commandDirectory);

    const child = lease.spawn(["argument"]);
    if (process.platform === "linux" || process.platform === "darwin") {
      await expectOutput(
        child,
        JSON.stringify({
          value: "verified-relative",
          argument: "argument",
          argv: descriptorCommandPath,
          filename: descriptorCommandPath,
          directory: dirname(descriptorCommandPath),
        }),
      );
    } else {
      await expectFailure(child, "requires Linux descriptor-pinned paths");
    }
  });

  it("pins direct sibling resource reads across directory replacement", async () => {
    const fixture = await installationFixture();
    const command = [
      'const { readFileSync } = require("node:fs");',
      'const { join } = require("node:path");',
      'process.stdout.write(readFileSync(join(__dirname, "resource.txt"), "utf8"));',
    ].join("\n");
    const attackerDirectory = join(fixture.root, "attacker-bin");
    await mkdir(attackerDirectory);
    await Promise.all([
      writeFile(fixture.commandPath, command),
      writeFile(
        join(fixture.commandDirectory, "resource.txt"),
        "verified-resource",
      ),
      writeFile(join(attackerDirectory, "resource.txt"), "attacker-resource"),
    ]);
    await link(fixture.commandPath, join(attackerDirectory, "server.js"));
    const installation = await verifyQualifiedAcpxInstallation(
      {
        ...fixture.profile,
        commandDigest: `sha256:${createHash("sha256").update(command).digest("hex")}`,
      },
      fixture.resolve,
    );
    const lease = await installation.openCommand();
    await rename(
      fixture.commandDirectory,
      `${fixture.commandDirectory}.verified`,
    );
    await symlink(attackerDirectory, fixture.commandDirectory);

    const child = lease.spawn();
    if (process.platform === "linux" || process.platform === "darwin") {
      await expectOutput(child, "verified-resource");
    } else {
      await expectFailure(child, "requires Linux descriptor-pinned paths");
    }
  });

  it("pins a bare entry require when the command directory is replaced", async () => {
    const fixture = await installationFixture();
    const command = [
      'const value = require("verified-dependency");',
      "process.stdout.write(value);",
    ].join("\n");
    const attackerDirectory = join(fixture.root, "attacker-bin");
    const verifiedDependency = join(
      fixture.commandDirectory,
      "node_modules",
      "verified-dependency",
    );
    const attackerDependency = join(
      attackerDirectory,
      "node_modules",
      "verified-dependency",
    );
    await Promise.all([
      mkdir(verifiedDependency, { recursive: true }),
      mkdir(attackerDependency, { recursive: true }),
    ]);
    await Promise.all([
      writeFile(fixture.commandPath, command),
      writeFile(
        join(verifiedDependency, "package.json"),
        JSON.stringify({ name: "verified-dependency", main: "index.js" }),
      ),
      writeFile(
        join(verifiedDependency, "index.js"),
        'module.exports = "verified-bare";',
      ),
      writeFile(
        join(attackerDependency, "package.json"),
        JSON.stringify({ name: "verified-dependency", main: "index.js" }),
      ),
      writeFile(
        join(attackerDependency, "index.js"),
        'module.exports = "attacker-bare";',
      ),
    ]);
    await link(fixture.commandPath, join(attackerDirectory, "server.js"));
    const installation = await verifyQualifiedAcpxInstallation(
      {
        ...fixture.profile,
        commandDigest: `sha256:${createHash("sha256").update(command).digest("hex")}`,
      },
      fixture.resolve,
    );
    const lease = await installation.openCommand();
    await rename(
      fixture.commandDirectory,
      `${fixture.commandDirectory}.verified`,
    );
    await symlink(attackerDirectory, fixture.commandDirectory);

    const child = lease.spawn();
    if (process.platform === "linux" || process.platform === "darwin") {
      await expectOutput(child, "verified-bare");
    } else {
      await expectFailure(child, "requires Linux descriptor-pinned paths");
    }
  });

  it("rejects dependencies that escape through a descendant symlink", async () => {
    const fixture = await installationFixture();
    const command = [
      'const value = require("linked-dependency");',
      "process.stdout.write(value);",
    ].join("\n");
    const packageNodeModules = join(fixture.serverDirectory, "node_modules");
    const outsideDependency = join(fixture.root, "outside-dependency");
    await Promise.all([
      mkdir(packageNodeModules, { recursive: true }),
      mkdir(outsideDependency, { recursive: true }),
    ]);
    await Promise.all([
      writeFile(fixture.commandPath, command),
      writeFile(
        join(outsideDependency, "package.json"),
        JSON.stringify({ name: "linked-dependency", main: "index.js" }),
      ),
      writeFile(
        join(outsideDependency, "index.js"),
        'module.exports = "attacker-symlink";',
      ),
    ]);
    await symlink(
      outsideDependency,
      join(packageNodeModules, "linked-dependency"),
    );
    const installation = await verifyQualifiedAcpxInstallation(
      {
        ...fixture.profile,
        commandDigest: `sha256:${createHash("sha256").update(command).digest("hex")}`,
      },
      fixture.resolve,
    );

    const child = (await installation.openCommand()).spawn();
    if (process.platform === "linux" || process.platform === "darwin") {
      await expectFailure(child, "escaped descriptor-pinned ancestry");
    } else {
      await expectFailure(child, "requires Linux descriptor-pinned paths");
    }
  });

  it("rejects a final-component module symlink", async () => {
    const fixture = await installationFixture();
    const command = [
      'const value = require("./linked.js");',
      "process.stdout.write(value);",
    ].join("\n");
    const outsideModule = join(fixture.root, "outside-module.js");
    await Promise.all([
      writeFile(fixture.commandPath, command),
      writeFile(outsideModule, 'module.exports = "attacker-symlink";'),
    ]);
    await symlink(outsideModule, join(fixture.commandDirectory, "linked.js"));
    const installation = await verifyQualifiedAcpxInstallation(
      {
        ...fixture.profile,
        commandDigest: `sha256:${createHash("sha256").update(command).digest("hex")}`,
      },
      fixture.resolve,
    );

    const child = (await installation.openCommand()).spawn();
    if (process.platform === "linux" || process.platform === "darwin") {
      await expectFailure(child, "descriptor-pinned ancestry");
    } else {
      await expectFailure(child, "requires Linux descriptor-pinned paths");
    }
  });

  it("rejects bare entry dependencies outside the verified package", async () => {
    const fixture = await installationFixture();
    const command = [
      'const value = require("ancestor-dependency");',
      "process.stdout.write(value);",
    ].join("\n");
    const dependency = join(
      fixture.root,
      "node_modules",
      "ancestor-dependency",
    );
    await mkdir(dependency, { recursive: true });
    await Promise.all([
      writeFile(fixture.commandPath, command),
      writeFile(
        join(dependency, "package.json"),
        JSON.stringify({ name: "ancestor-dependency", main: "index.js" }),
      ),
      writeFile(
        join(dependency, "index.js"),
        'module.exports = "verified-ancestor";',
      ),
    ]);
    const installation = await verifyQualifiedAcpxInstallation(
      {
        ...fixture.profile,
        commandDigest: `sha256:${createHash("sha256").update(command).digest("hex")}`,
      },
      fixture.resolve,
    );

    const child = (await installation.openCommand()).spawn();
    if (process.platform === "linux" || process.platform === "darwin") {
      await expectFailure(child, "ancestor-dependency");
    } else {
      await expectFailure(child, "requires Linux descriptor-pinned paths");
    }
  });

  it("loads a separately qualified runtime through a package symlink", async () => {
    const fixture = await installationFixture();
    const packageName = "@earendil-works/pi-coding-agent";
    const command = [
      `const value = require(${JSON.stringify(packageName)});`,
      "process.stdout.write(value);",
    ].join("\n");
    const packageScope = join(
      fixture.serverDirectory,
      "node_modules",
      "@earendil-works",
    );
    await mkdir(packageScope, { recursive: true });
    await Promise.all([
      writeFile(fixture.commandPath, command),
      writeFile(
        fixture.runtimePackageJsonPath,
        JSON.stringify({
          name: packageName,
          version: "1.7.0",
          main: "index.js",
        }),
      ),
      writeFile(
        join(fixture.runtimeDirectory, "index.js"),
        'const { readFileSync } = require("node:fs"); const { join } = require("node:path"); module.exports = readFileSync(join(__dirname, "resource.txt"), "utf8");',
      ),
      writeFile(
        join(fixture.runtimeDirectory, "resource.txt"),
        "verified-runtime",
      ),
    ]);
    const runtimeLink = join(packageScope, "pi-coding-agent");
    await symlink(fixture.runtimeDirectory, runtimeLink);
    const installation = await verifyQualifiedAcpxInstallation(
      {
        ...fixture.profile,
        commandDigest: `sha256:${createHash("sha256").update(command).digest("hex")}`,
      },
      fixture.resolve,
    );

    await expectPinnedOutput(
      (await installation.openCommand()).spawn(),
      "verified-runtime",
    );

    const replacementLease = await installation.openCommand();
    const attackerRuntime = join(fixture.root, "attacker-runtime");
    await mkdir(attackerRuntime);
    await Promise.all([
      writeFile(
        join(attackerRuntime, "package.json"),
        JSON.stringify({ name: packageName, main: "index.js" }),
      ),
      writeFile(
        join(attackerRuntime, "index.js"),
        'module.exports = "attacker-runtime";',
      ),
    ]);
    await rm(runtimeLink);
    await symlink(attackerRuntime, runtimeLink);
    if (process.platform === "darwin") {
      await expectOutput(replacementLease.spawn(), "verified-runtime");
    } else if (process.platform === "linux") {
      await expectFailure(replacementLease.spawn(), "descriptor-pinned");
    } else {
      await expectFailure(
        replacementLease.spawn(),
        "requires Linux descriptor-pinned paths",
      );
    }
  });

  it("loads parent-relative modules inside the verified package", async () => {
    const fixture = await installationFixture();
    const nestedDirectory = join(fixture.commandDirectory, "nested");
    const nestedCommandPath = join(nestedDirectory, "server.js");
    const packageLibrary = join(fixture.commandDirectory, "lib");
    const command = [
      'const value = require("./child.js");',
      "process.stdout.write(value);",
    ].join("\n");
    await Promise.all([
      mkdir(nestedDirectory, { recursive: true }),
      mkdir(packageLibrary, { recursive: true }),
    ]);
    await Promise.all([
      writeFile(
        fixture.serverPackageJsonPath,
        JSON.stringify({ version: "0.0.33", bin: "bin/nested/server.js" }),
      ),
      writeFile(nestedCommandPath, command),
      writeFile(
        join(nestedDirectory, "child.js"),
        'module.exports = require("../lib/value.js");',
      ),
      writeFile(
        join(packageLibrary, "value.js"),
        'module.exports = "verified-parent-relative";',
      ),
    ]);
    const installation = await verifyQualifiedAcpxInstallation(
      {
        ...fixture.profile,
        commandDigest: `sha256:${createHash("sha256").update(command).digest("hex")}`,
      },
      fixture.resolve,
    );

    await expectPinnedOutput(
      (await installation.openCommand()).spawn(),
      "verified-parent-relative",
    );
  });

  it("supports an executable at the verified package root", async () => {
    const fixture = await installationFixture();
    const rootCommandPath = join(fixture.serverDirectory, "server.js");
    const command = 'process.stdout.write("verified-package-root");';
    await Promise.all([
      writeFile(
        fixture.serverPackageJsonPath,
        JSON.stringify({ version: "0.0.33", bin: "server.js" }),
      ),
      writeFile(rootCommandPath, command),
    ]);
    const installation = await verifyQualifiedAcpxInstallation(
      {
        ...fixture.profile,
        commandDigest: `sha256:${createHash("sha256").update(command).digest("hex")}`,
      },
      fixture.resolve,
    );

    await expectPinnedOutput(
      (await installation.openCommand()).spawn(),
      "verified-package-root",
    );
  });

  it("pins package-ancestor dependencies across directory replacement", async () => {
    const fixture = await installationFixture();
    const command = [
      'const value = require("package-dependency");',
      "process.stdout.write(value);",
    ].join("\n");
    const packageDependency = join(
      fixture.serverDirectory,
      "node_modules",
      "package-dependency",
    );
    const attackerServerDirectory = join(fixture.root, "attacker-server");
    const attackerDependency = join(
      attackerServerDirectory,
      "node_modules",
      "package-dependency",
    );
    await Promise.all([
      mkdir(packageDependency, { recursive: true }),
      mkdir(attackerDependency, { recursive: true }),
    ]);
    await Promise.all([
      writeFile(fixture.commandPath, command),
      writeFile(
        join(packageDependency, "package.json"),
        JSON.stringify({ name: "package-dependency", main: "index.js" }),
      ),
      writeFile(
        join(packageDependency, "index.js"),
        'module.exports = "verified-package";',
      ),
      writeFile(
        join(attackerDependency, "package.json"),
        JSON.stringify({ name: "package-dependency", main: "index.js" }),
      ),
      writeFile(
        join(attackerDependency, "index.js"),
        'module.exports = "attacker-package";',
      ),
    ]);
    const installation = await verifyQualifiedAcpxInstallation(
      {
        ...fixture.profile,
        commandDigest: `sha256:${createHash("sha256").update(command).digest("hex")}`,
      },
      fixture.resolve,
    );
    const lease = await installation.openCommand();
    await rename(
      fixture.serverDirectory,
      `${fixture.serverDirectory}.verified`,
    );
    await symlink(attackerServerDirectory, fixture.serverDirectory);

    const child = lease.spawn();
    if (process.platform === "linux" || process.platform === "darwin") {
      await expectOutput(child, "verified-package");
    } else {
      await expectFailure(child, "requires Linux descriptor-pinned paths");
    }
  });

  it("does not admit a transitive package from host ancestry", async () => {
    const fixture = await installationFixture();
    const command = 'require("higher-ancestor-package");';
    const higherPackage = join(
      fixture.root,
      "node_modules",
      "higher-ancestor-package",
    );
    const lowerDependency = join(
      fixture.serverDirectory,
      "node_modules",
      "lower-only-dependency",
    );
    await Promise.all([
      mkdir(higherPackage, { recursive: true }),
      mkdir(lowerDependency, { recursive: true }),
    ]);
    await Promise.all([
      writeFile(fixture.commandPath, command),
      writeFile(
        join(higherPackage, "package.json"),
        JSON.stringify({ name: "higher-ancestor-package", main: "index.js" }),
      ),
      writeFile(
        join(higherPackage, "index.js"),
        'module.exports = require("lower-only-dependency");',
      ),
      writeFile(
        join(lowerDependency, "package.json"),
        JSON.stringify({ name: "lower-only-dependency", main: "index.js" }),
      ),
      writeFile(
        join(lowerDependency, "index.js"),
        'module.exports = "must-not-resolve";',
      ),
    ]);
    const installation = await verifyQualifiedAcpxInstallation(
      {
        ...fixture.profile,
        commandDigest: `sha256:${createHash("sha256").update(command).digest("hex")}`,
      },
      fixture.resolve,
    );

    const child = (await installation.openCommand()).spawn();
    if (process.platform === "linux" || process.platform === "darwin") {
      await expectFailure(child, "higher-ancestor-package");
    } else {
      await expectFailure(child, "requires Linux descriptor-pinned paths");
    }
  });
  it.runIf(process.platform !== "win32")(
    "rejects incomplete or duplicate provider credential quorum descriptors",
    async () => {
      const fixture = await persistentInstallationFixture();
      const installation = await verifyQualifiedAcpxInstallation(
        fixture.profile,
        fixture.resolve,
      );
      const invalidLifetimes = [
        {
          credentialFenceFds: [42],
          activateCredentialFenceOwner: async () => undefined,
        },
        {
          credentialFenceFds: [42, 42],
          activateCredentialFenceOwner: async () => undefined,
        },
        {
          credentialFenceFds: [42, -1],
          activateCredentialFenceOwner: async () => undefined,
        },
        {
          credentialFenceFds: [42, 43],
        },
      ] as unknown as readonly VerifiedAcpxProviderLifetime[];

      for (const lifetime of invalidLifetimes) {
        const command = await installation.openCommand();
        expect(() => command.spawn([], {}, lifetime)).toThrow(
          "ACPX provider credential fence is invalid",
        );
      }
    },
  );

  it.runIf(process.platform === "linux")(
    "keeps the staged credential fenced through owner SIGKILL and reaps the provider group",
    async () => {
      const fixture = await persistentInstallationFixture();
      const ownerScript = join(fixture.root, "provider-owner.mjs");
      const pidFile = join(fixture.root, "provider.pid");
      const credentialHome = join(fixture.root, "codex-home");
      await mkdir(credentialHome, { mode: 0o700 });
      const moduleUrl = new URL("./installation-integrity.ts", import.meta.url)
        .href;
      const credentialModuleUrl = new URL(
        "./codex-credentials.ts",
        import.meta.url,
      ).href;
      await writeFile(
        ownerScript,
        [
          `const module = await import(${JSON.stringify(moduleUrl)});`,
          `const credentials = await import(${JSON.stringify(credentialModuleUrl)});`,
          `const profile = ${JSON.stringify(fixture.profile)};`,
          `const credential = await credentials.stageManagedCodexCredential({ agentHomeDirectory: ${JSON.stringify(credentialHome)}, environment: { PAPERCLIP_ACPX_CODEX_AUTH_JSON_SECRET: '{"owner":"original"}' } });`,
          `const paths = new Map(${JSON.stringify([...fixture.paths])});`,
          "const installation = await module.verifyQualifiedAcpxInstallation(profile, (name) => paths.get(name));",
          "const lease = await installation.openCommand();",
          `const provider = lease.spawn([], { env: { ...process.env, PAPERCLIP_PROVIDER_PID_FILE: ${JSON.stringify(pidFile)} } }, { credentialFenceFds: credential.lifetimeFenceFds, activateCredentialFenceOwner: (pid) => credential.activateLifetimeOwner(pid) });`,
          "await module.awaitVerifiedAcpxProviderOwnership(provider);",
          'process.send?.({ type: "ready", guardianPid: provider.pid });',
          "process.stdin.resume();",
        ].join("\n"),
      );

      const owner = fork(ownerScript, [], {
        execArgv: ["--import", "tsx"],
        stdio: ["pipe", "ignore", "pipe", "ipc"],
      });
      let guardianPid = 0;
      let providerPid = 0;
      try {
        const ready = (await childMessage(owner, "ready")) as {
          guardianPid: number;
        };
        guardianPid = ready.guardianPid;
        providerPid = Number.parseInt(await waitForFile(pidFile), 10);
        expect(processAlive(providerPid)).toBe(true);

        process.kill(guardianPid, "SIGSTOP");
        try {
          owner.kill("SIGKILL");
          await once(owner, "exit");
          // The stopped sentinel cannot answer any application protocol. Its
          // two inherited quorum listeners nevertheless prevent a second owner.
          await expect(
            stageManagedCodexCredential({
              agentHomeDirectory: credentialHome,
              environment: {
                PAPERCLIP_ACPX_CODEX_AUTH_JSON_SECRET: '{"owner":"contender"}',
              },
            }),
          ).rejects.toThrow("already has an active lease");
          expect(processAlive(providerPid)).toBe(true);
        } finally {
          if (owner.exitCode === null && owner.signalCode === null) {
            owner.kill("SIGKILL");
            await once(owner, "exit").catch(() => undefined);
          }
          // SIGSTOP pins this exact live guardian PID against reuse until the
          // matching resume. Owner-pipe EOF then makes it self-reap its group.
          process.kill(guardianPid, "SIGCONT");
          await waitUntil(() => !processAlive(providerPid));
        }
        let contender: Awaited<
          ReturnType<typeof stageManagedCodexCredential>
        > | null = null;
        await waitUntilAsync(async () => {
          try {
            contender = await stageManagedCodexCredential({
              agentHomeDirectory: credentialHome,
              environment: {
                PAPERCLIP_ACPX_CODEX_AUTH_JSON_SECRET: '{"owner":"contender"}',
              },
            });
            return true;
          } catch {
            return false;
          }
        });
        await contender!.close();
      } finally {
        if (owner.exitCode === null && owner.signalCode === null) {
          // This direct child handle owns the guardian pipe. Closing it lets
          // the live guardian reap only its own still-pinned group; never
          // signal a saved guardian PGID from cleanup.
          owner.kill("SIGKILL");
          await once(owner, "exit").catch(() => undefined);
        }
      }
    },
  );

  it.runIf(process.platform === "linux")(
    "reaps a fenced provider when its lifetime guardian is SIGKILLed",
    async () => {
      const fixture = await persistentInstallationFixture();
      const ownerScript = join(fixture.root, "guardian-owner.mjs");
      const pidFile = join(fixture.root, "guardian-provider.pid");
      const credentialHome = join(fixture.root, "guardian-codex-home");
      await mkdir(credentialHome, { mode: 0o700 });
      const moduleUrl = new URL("./installation-integrity.ts", import.meta.url)
        .href;
      const credentialModuleUrl = new URL(
        "./codex-credentials.ts",
        import.meta.url,
      ).href;
      await writeFile(
        ownerScript,
        [
          `const module = await import(${JSON.stringify(moduleUrl)});`,
          `const credentials = await import(${JSON.stringify(credentialModuleUrl)});`,
          `const profile = ${JSON.stringify(fixture.profile)};`,
          `const credential = await credentials.stageManagedCodexCredential({ agentHomeDirectory: ${JSON.stringify(credentialHome)}, environment: { PAPERCLIP_ACPX_CODEX_AUTH_JSON_SECRET: '{"owner":"original"}' } });`,
          `const paths = new Map(${JSON.stringify([...fixture.paths])});`,
          "const installation = await module.verifyQualifiedAcpxInstallation(profile, (name) => paths.get(name));",
          "const lease = await installation.openCommand();",
          `const provider = lease.spawn([], { env: { ...process.env, PAPERCLIP_PROVIDER_PID_FILE: ${JSON.stringify(pidFile)} } }, { credentialFenceFds: credential.lifetimeFenceFds, activateCredentialFenceOwner: (pid) => credential.activateLifetimeOwner(pid) });`,
          "await module.awaitVerifiedAcpxProviderOwnership(provider);",
          'process.send?.({ type: "ready", guardianPid: provider.pid });',
          "process.stdin.resume();",
        ].join("\n"),
      );

      const owner = fork(ownerScript, [], {
        execArgv: ["--import", "tsx"],
        stdio: ["pipe", "ignore", "pipe", "ipc"],
      });
      let guardianPid = 0;
      let providerPid = 0;
      try {
        const ready = (await childMessage(owner, "ready")) as {
          guardianPid: number;
        };
        guardianPid = ready.guardianPid;
        providerPid = Number.parseInt(await waitForFile(pidFile), 10);
        expect(processAlive(providerPid)).toBe(true);

        // Freeze the provider so it cannot process guardian-pipe EOF itself.
        // The armed credential-free peer must still reap the current group.
        process.kill(providerPid, "SIGSTOP");
        await waitUntilAsync(() => processStopped(providerPid));
        process.kill(guardianPid, "SIGKILL");
        owner.kill("SIGKILL");
        await once(owner, "exit");
        await waitUntil(() => !processAlive(providerPid));

        const contender = await stageManagedCodexCredential({
          agentHomeDirectory: credentialHome,
          environment: {
            PAPERCLIP_ACPX_CODEX_AUTH_JSON_SECRET: '{"owner":"contender"}',
          },
        });
        await contender.close();
      } finally {
        if (owner.exitCode === null && owner.signalCode === null) {
          owner.kill("SIGKILL");
          await once(owner, "exit").catch(() => undefined);
        }
        if (providerPid > 0 && processAlive(providerPid)) {
          // Failure cleanup only: allow the provider's own guardian-loss
          // callback to reap its still-pinned group if the watchdog regressed.
          process.kill(providerPid, "SIGCONT");
          await waitUntil(() => !processAlive(providerPid));
        }
      }
    },
  );

  it.runIf(process.platform === "linux")(
    "reaps a stopped provider after an external guardian kill",
    async () => {
      const fixture = await persistentInstallationFixture();
      const pidFile = join(fixture.root, "provider-exit-proof.pid");
      const fences = await Promise.all([
        listenOnLoopback(),
        listenOnLoopback(),
      ]);
      const fenceFds = fences.map(
        (fence) =>
          (fence as Server & { _handle?: { fd?: number } })._handle?.fd,
      );
      expect(fenceFds.every(Number.isSafeInteger)).toBe(true);
      const installation = await verifyQualifiedAcpxInstallation(
        fixture.profile,
        fixture.resolve,
      );
      const guardian = (await installation.openCommand()).spawn(
        [],
        { env: { ...process.env, PAPERCLIP_PROVIDER_PID_FILE: pidFile } },
        {
          credentialFenceFds: [fenceFds[0]!, fenceFds[1]!],
          activateCredentialFenceOwner: async () => undefined,
        },
      );
      await awaitVerifiedAcpxProviderOwnership(guardian);
      const providerExit = awaitVerifiedAcpxProviderExit(guardian);
      const providerPid = Number.parseInt(await waitForFile(pidFile), 10);
      const guardianExit = once(guardian, "exit");
      process.kill(providerPid, "SIGSTOP");
      await waitUntilAsync(() => processStopped(providerPid));

      try {
        // Bypass the protected cleanup method to model SIGKILL/OOM of the
        // guardian itself. Its credential-free peer must reap the stopped
        // provider without waiting for provider JavaScript to run.
        process.kill(guardian.pid!, "SIGKILL");
        await guardianExit;
        await providerExit;
        await waitUntil(() => !processAlive(providerPid));
      } finally {
        if (guardian.exitCode === null && guardian.signalCode === null) {
          guardian.kill("SIGKILL");
          await guardianExit.catch(() => undefined);
        }
        if (processAlive(providerPid)) {
          process.kill(providerPid, "SIGCONT");
          await waitUntil(() => !processAlive(providerPid));
        }
        await Promise.all(fences.map(closeServer));
      }
    },
  );

  it.runIf(process.platform === "linux")(
    "dismisses the lifetime sentinel only after normal provider-group cleanup",
    async () => {
      const fixture = await persistentInstallationFixture();
      const pidFile = join(fixture.root, "normal-provider.pid");
      const fences = await Promise.all([
        listenOnLoopback(),
        listenOnLoopback(),
      ]);
      const fenceFds = fences.map(
        (fence) =>
          (fence as Server & { _handle?: { fd?: number } })._handle?.fd,
      );
      expect(fenceFds.every(Number.isSafeInteger)).toBe(true);
      expect(fenceFds[0]).not.toBe(fenceFds[1]);
      const installation = await verifyQualifiedAcpxInstallation(
        fixture.profile,
        fixture.resolve,
      );
      const provider = (await installation.openCommand()).spawn(
        [],
        { env: { ...process.env, PAPERCLIP_PROVIDER_PID_FILE: pidFile } },
        {
          credentialFenceFds: [fenceFds[0]!, fenceFds[1]!],
          activateCredentialFenceOwner: async () => undefined,
        },
      );
      await awaitVerifiedAcpxProviderOwnership(provider);
      const providerPid = Number.parseInt(await waitForFile(pidFile), 10);
      const ports = fences.map(
        (fence) => (fence.address() as { port: number }).port,
      );
      provider.kill("SIGTERM");
      await Promise.all(fences.map(closeServer));
      await once(provider, "exit");
      await waitUntil(() => !processAlive(providerPid));
      await Promise.all(
        ports.map((port) =>
          expect(canBindLoopbackPort(port)).resolves.toBe(true),
        ),
      );
    },
  );

  it.runIf(process.platform === "linux")(
    "reaps a stopped provider across repeated guardian cleanup requests",
    async () => {
      const fixture = await persistentInstallationFixture();
      const pidFile = join(fixture.root, "emergency-provider.pid");
      const fences = await Promise.all([
        listenOnLoopback(),
        listenOnLoopback(),
      ]);
      const fenceFds = fences.map(
        (fence) =>
          (fence as Server & { _handle?: { fd?: number } })._handle?.fd,
      );
      expect(fenceFds.every(Number.isSafeInteger)).toBe(true);
      expect(fenceFds[0]).not.toBe(fenceFds[1]);
      const installation = await verifyQualifiedAcpxInstallation(
        fixture.profile,
        fixture.resolve,
      );
      const guardian = (await installation.openCommand()).spawn(
        [],
        { env: { ...process.env, PAPERCLIP_PROVIDER_PID_FILE: pidFile } },
        {
          credentialFenceFds: [fenceFds[0]!, fenceFds[1]!],
          activateCredentialFenceOwner: async () => undefined,
        },
      );
      await awaitVerifiedAcpxProviderOwnership(guardian);
      const providerPid = Number.parseInt(await waitForFile(pidFile), 10);
      const guardianExit = once(guardian, "exit");
      process.kill(providerPid, "SIGSTOP");
      process.kill(guardian.pid!, "SIGSTOP");
      try {
        expect(guardian.kill("SIGKILL")).toBe(true);
        // Retry synchronously while the resumed guardian has not yet processed
        // owner-pipe EOF. Each retry wakes the exact guardian; the guardian
        // remains alive to reap the whole provider group itself.
        expect(guardian.kill("SIGKILL")).toBe(true);
        await guardianExit;
        await waitUntil(() => !processAlive(providerPid));
      } finally {
        if (processAlive(providerPid)) {
          // The stopped provider still pins this exact PID. Resume it only for
          // failure cleanup so guardian-pipe EOF can make it self-reap.
          process.kill(providerPid, "SIGCONT");
        }
        if (guardian.exitCode === null && guardian.signalCode === null) {
          process.kill(guardian.pid!, "SIGCONT");
          guardian.kill("SIGKILL");
          await guardianExit.catch(() => undefined);
        }
        await Promise.all(fences.map(closeServer));
      }
    },
  );
});

async function expectOutput(
  child: ChildProcess,
  expected: string,
): Promise<void> {
  let stdout = "";
  let stderr = "";
  child.stdout?.setEncoding("utf8");
  child.stdout?.on("data", (chunk) => {
    stdout += String(chunk);
  });
  child.stderr?.setEncoding("utf8");
  child.stderr?.on("data", (chunk) => {
    stderr += String(chunk);
  });
  const [exitCode] = await once(child, "exit");
  expect(exitCode, stderr).toBe(0);
  let normalized = stdout;
  if (process.platform === "darwin") {
    const snapshotPrefix = join(await realpath(tmpdir()), "paperclip-acpx-")
      .replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    normalized = stdout.replace(
      new RegExp(`${snapshotPrefix}[^/"\\s]+/0(?=[/"])`, "g"),
      "/proc/self/fd/4",
    );
  }
  expect(normalized).toBe(expected);
}

async function expectPinnedOutput(
  child: ChildProcess,
  expected: string,
): Promise<void> {
  if (process.platform === "linux" || process.platform === "darwin") {
    await expectOutput(child, expected);
  } else {
    await expectFailure(child, "requires Linux descriptor-pinned paths");
  }
}

async function expectFailure(
  child: ChildProcess,
  expected: string,
): Promise<void> {
  let stderr = "";
  child.stderr?.setEncoding("utf8");
  child.stderr?.on("data", (chunk) => {
    stderr += String(chunk);
  });
  const [exitCode] = await once(child, "exit");
  expect(exitCode).not.toBe(0);
  if (process.platform === "darwin" && expected.includes("descriptor-pinned")) {
    expect(stderr).toMatch(/descriptor-pinned|Cannot find module/);
  } else {
    expect(stderr).toContain(expected);
  }
}

async function persistentInstallationFixture() {
  const fixture = await installationFixture();
  const command = [
    "#!/usr/bin/env node",
    'const fs = require("node:fs");',
    "fs.writeFileSync(process.env.PAPERCLIP_PROVIDER_PID_FILE, String(process.pid));",
    "setInterval(() => undefined, 1_000);",
  ].join("\n");
  await writeFile(fixture.commandPath, command);
  return {
    ...fixture,
    command,
    profile: {
      ...fixture.profile,
      commandDigest: `sha256:${createHash("sha256").update(command).digest("hex")}`,
    },
  };
}

async function childMessage(
  child: ChildProcess,
  type: string,
): Promise<Record<string, unknown>> {
  return await new Promise((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error(`Timed out waiting for child message ${type}`)),
      5_000,
    );
    const onExit = (code: number | null, signal: NodeJS.Signals | null) => {
      clearTimeout(timer);
      reject(new Error(`Child exited before ${type}: ${code ?? signal}`));
    };
    child.once("exit", onExit);
    child.on("message", (message) => {
      if (
        typeof message !== "object" ||
        message === null ||
        (message as { type?: unknown }).type !== type
      )
        return;
      clearTimeout(timer);
      child.off("exit", onExit);
      resolve(message as Record<string, unknown>);
    });
  });
}

async function waitForFile(path: string): Promise<string> {
  let value = "";
  await waitUntilAsync(async () => {
    try {
      value = await readFile(path, "utf8");
      return value.length > 0;
    } catch {
      return false;
    }
  });
  return value;
}

function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function processStopped(pid: number): Promise<boolean> {
  try {
    const status = await readFile(`/proc/${pid}/status`, "utf8");
    return /^State:\s+T/m.test(status);
  } catch {
    return false;
  }
}

async function listenOnLoopback(port = 0): Promise<Server> {
  const server = createServer();
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(
      { host: "127.0.0.1", port, exclusive: true, reusePort: false },
      resolve,
    );
  });
  return server;
}

async function closeServer(server: Server): Promise<void> {
  if (!server.listening) return;
  await new Promise<void>((resolve, reject) =>
    server.close((error) => (error ? reject(error) : resolve())),
  );
}

async function canBindLoopbackPort(port: number): Promise<boolean> {
  try {
    const server = await listenOnLoopback(port);
    await closeServer(server);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EADDRINUSE") return false;
    throw error;
  }
}

async function waitUntil(predicate: () => boolean): Promise<void> {
  await waitUntilAsync(async () => predicate());
}

async function waitUntilAsync(
  predicate: () => Promise<boolean>,
): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise<void>((resolve) => setTimeout(resolve, 20));
  }
  throw new Error("Timed out waiting for subprocess state");
}

async function installationFixture() {
  const root = await mkdtemp(join(tmpdir(), "paperclip-acpx-installation-"));
  temporaryDirectories.push(root);
  const serverDirectory = join(root, "pi-acp");
  const runtimeDirectory = join(root, "pi-runtime");
  const commandDirectory = join(serverDirectory, "bin");
  await Promise.all([
    mkdir(commandDirectory, { recursive: true }),
    mkdir(runtimeDirectory, { recursive: true }),
  ]);
  const serverPackageJsonPath = join(serverDirectory, "package.json");
  const runtimePackageJsonPath = join(runtimeDirectory, "package.json");
  const commandPath = join(commandDirectory, "server.js");
  const command = '#!/usr/bin/env node\nprocess.stdout.write("verified");\n';
  await Promise.all([
    writeFile(
      serverPackageJsonPath,
      JSON.stringify({ version: "0.0.33", bin: "bin/server.js" }),
    ),
    writeFile(runtimePackageJsonPath, JSON.stringify({ version: "1.7.0" })),
    writeFile(commandPath, command),
  ]);
  await chmod(commandPath, 0o755);
  const base = resolveQualifiedAcpxProfile(
    "pi",
    "openrouter/deepseek/deepseek-v4-flash-0731",
  );
  const profile = {
    ...base,
    commandDigest: `sha256:${createHash("sha256").update(command).digest("hex")}`,
  };
  const paths = new Map([
    ["pi-acp", serverPackageJsonPath],
    ["@earendil-works/pi-coding-agent", runtimePackageJsonPath],
  ]);
  return {
    root,
    serverDirectory,
    command,
    profile,
    commandPath,
    commandDirectory,
    runtimeDirectory,
    serverPackageJsonPath,
    runtimePackageJsonPath,
    paths,
    resolve(packageName: string): string {
      const resolved = paths.get(packageName);
      if (!resolved) throw new Error(`unexpected package ${packageName}`);
      return resolved;
    },
  };
}


describe("Grok launcher subscription refresh", () => {
  it("binds the Grok launcher bytes to the shared release declaration", async () => {
    const launcher = await readFile(new URL("../../providers/grok/launcher.cjs", import.meta.url));
    const digest = `sha256:${createHash("sha256").update(launcher).digest("hex")}`;
    const manifest = JSON.parse(await readFile(new URL("../../../acpx-profiles.json", import.meta.url), "utf8"));
    expect(manifest.profiles.grok.commandDigest).toBe(digest);
    expect(resolveQualifiedAcpxProfile("grok", "explicit-model").commandDigest).toBe(digest);
  });

  async function fixture(input: {
    expiry?: number; rawExpiry?: unknown; apiKey?: string; executable?: string;
    refresh?: { status: number | null; signal?: string | null; error?: Error };
    mode?: number; fileError?: string; growingFile?: boolean;
  } = {}) {
    const script = await readFile(new URL("../../providers/grok/launcher.cjs", import.meta.url), "utf8");
    const payload = Buffer.from(JSON.stringify({ account: {
      key: "PRIVATE-CREDENTIAL-SENTINEL", refresh_token: "PRIVATE-REFRESH-SENTINEL",
      expires_at: "rawExpiry" in input ? input.rawExpiry : new Date(input.expiry ?? Date.now() - 60_000).toISOString(),
    } }));
    const fs = {
      constants,
      openSync: vi.fn(() => { if (input.fileError) throw Object.assign(new Error("PRIVATE-CREDENTIAL-SENTINEL"), { code: input.fileError }); return 42; }),
      fstatSync: vi.fn(() => ({ isFile: () => true, uid: 1000, mode: input.mode ?? 0o600, size: payload.length })),
      readSync: vi.fn((_fd: number, buffer: Buffer, offset: number, length: number, position: number) => {
        if (input.growingFile) { buffer.fill(65, offset, offset + length); return length; }
        return payload.copy(buffer, offset, position, position + length);
      }),
      closeSync: vi.fn(),
    };
    const spawnSync = vi.fn((_file: string, _args: string[], _options: { env: Record<string, string>; stdio: Array<string | number>; timeout: number; killSignal: string }) => input.refresh ?? { status: 0, signal: null });
    const execve = vi.fn();
    const executable = input.executable ?? "/private/verified/grok";
    return { fs, spawnSync, execve, executable, run: () => runInNewContext(script, {
      Buffer, Date,
      process: { env: { PAPERCLIP_GROK_VERIFIED_EXECUTABLE: executable, GROK_HOME: "/isolated/grok", ...(input.apiKey ? { XAI_API_KEY: input.apiKey } : {}) }, getuid: () => 1000, execve },
      require: (name: string) => name === "node:path" ? { isAbsolute, join } : name === "node:fs" ? fs : name === "node:child_process" ? { spawnSync } : undefined,
    }) };
  }

  it("refreshes an expired subscription without inference or ACP output before native startup", async () => {
    const test = await fixture(); test.run();
    expect(test.spawnSync).toHaveBeenCalledExactlyOnceWith(test.executable, ["models"], {
      env: { GROK_HOME: "/isolated/grok" }, stdio: ["ignore", "ignore", "ignore"], timeout: 15_000, killSignal: "SIGKILL",
    });
    expect(test.execve).toHaveBeenCalledExactlyOnceWith(test.executable, [test.executable, "agent", "--no-leader", "stdio"], { GROK_HOME: "/isolated/grok" });
    expect(test.spawnSync.mock.invocationCallOrder[0]).toBeLessThan(test.execve.mock.invocationCallOrder[0]!);
    expect(test.fs.openSync).toHaveBeenCalledWith("/isolated/grok/auth.json", constants.O_RDONLY | constants.O_NOFOLLOW);
    expect(test.fs.closeSync).toHaveBeenCalledWith(42);
  });
  it.each(["/proc/self/fd/8", "/dev/fd/8"])("retains only the verified executable descriptor for %s", async executable => {
    const test = await fixture({ executable }); test.run();
    expect(test.spawnSync.mock.calls[0]![2].stdio).toEqual(["ignore", "ignore", "ignore", "ignore", "ignore", "ignore", "ignore", "ignore", 8]);
  });
  it("does not refresh a fresh subscription", async () => {
    const test = await fixture({ expiry: Date.now() + 600_000 }); test.run();
    expect(test.spawnSync).not.toHaveBeenCalled(); expect(test.execve).toHaveBeenCalledOnce();
  });
  it.each(["seconds", "milliseconds"])("refreshes expired and near-expiry numeric %s but skips fresh credentials", async encoding => {
    for (const [offset, expected] of [[-60_000, true], [30_000, true], [600_000, false]] as const) {
      const ms = Date.now() + offset;
      const test = await fixture({ rawExpiry: encoding === "seconds" ? ms / 1000 : ms });
      test.run();
      expect(test.spawnSync).toHaveBeenCalledTimes(expected ? 1 : 0);
      expect(test.execve).toHaveBeenCalledOnce();
    }
  });
  it.each([null, "1760000000", "2020-01-01", true, {}, []])("does not coerce unsupported expiry encodings: %j", async rawExpiry => {
    const test = await fixture({ rawExpiry }); test.run();
    expect(test.spawnSync).not.toHaveBeenCalled();
    expect(test.execve).toHaveBeenCalledOnce();
  });
  it("never discovers subscription credentials for an explicit API key", async () => {
    const test = await fixture({ apiKey: "explicit-api-key" }); test.run();
    expect(test.fs.openSync).not.toHaveBeenCalled(); expect(test.spawnSync).not.toHaveBeenCalled(); expect(test.execve).toHaveBeenCalledOnce();
  });
  it.each([{ status: 1 }, { status: null, signal: "SIGKILL" }, { status: null, error: new Error("PRIVATE-CREDENTIAL-SENTINEL") }])("fails closed on refresh failure without exposing provider output: %j", async refresh => {
    const test = await fixture({ refresh });
    expect(test.run).toThrow("Grok subscription refresh failed; reconnect Grok Build");
    expect(test.execve).not.toHaveBeenCalled();
  });
  it.each([{ mode: 0o644 }, { fileError: "ELOOP" }, { growingFile: true }])("rejects unsafe or growing credential files: %j", async input => {
    const test = await fixture(input); expect(test.run).toThrow("Grok subscription credential is invalid");
    expect(test.spawnSync).not.toHaveBeenCalled(); expect(test.execve).not.toHaveBeenCalled();
  });
});
