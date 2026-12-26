import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { codexSandboxReadablePath } from "./codex-sandbox-path.js";
import { createIsolatedCodexAppServerArgs } from "./codex-security-config.js";

const created: string[] = [];
afterEach(() => { for (const path of created.splice(0)) rmSync(path, { recursive: true, force: true }); });

function scratch(): string {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "codex-sandbox-path-")));
  created.push(base);
  return base;
}

const sharedTemporaryFolder = /^\/private\/(var\/)?tmp(\/|$)/.test(realpathSync(tmpdir()));

const filter = (path: string, granted: string[], denied: string[] = []) =>
  codexSandboxReadablePath(path, granted, denied, "darwin");

describe.skipIf(process.platform === "win32")("codexSandboxReadablePath on macOS", () => {
  it.skipIf(sharedTemporaryFolder)("drops missing entries and entries under per-user or temporary roots, and keeps the order", () => {
    const base = scratch();
    const tempBin = join(base, "bin");
    mkdirSync(tempBin);
    const userBin = join(homedir(), ".paperclip-test-missing", "bin");
    const path = ["/node_modules/.bin", userBin, tempBin, "/usr/bin", "/bin"].join(":");
    expect(filter(path, [])).toBe("/usr/bin:/bin");
  });

  it("drops the macOS cryptex entries that path_helper adds", () => {
    expect(filter("/System/Cryptexes/App/usr/bin:/usr/bin", [])).toBe("/usr/bin");
  });

  it("keeps entries that a granted root covers, also before they exist", () => {
    const base = scratch();
    const workspaceBin = join(base, "workspace", "node_modules", ".bin");
    const toolBin = join(base, "tools", "node", "bin");
    mkdirSync(toolBin, { recursive: true });
    const path = [workspaceBin, toolBin, "/bin"].join(":");
    expect(filter(path, [join(base, "workspace"), join(base, "tools")])).toBe(path);
  });

  it("keeps the folder of a granted file, such as the server node executable", () => {
    const base = scratch();
    const toolBin = join(base, "tools", "node", "bin");
    mkdirSync(toolBin, { recursive: true });
    writeFileSync(join(toolBin, "node"), "");
    symlinkSync(toolBin, join(base, "bin-link"));
    const path = [toolBin, join(base, "bin-link"), "/bin"].join(":");
    expect(filter(path, [join(toolBin, "node")])).toBe(path);
    expect(filter(path, [join(toolBin, "node")], [toolBin])).toBe("/bin");
  });

  it("follows symlinks in both directions", () => {
    const base = scratch();
    const real = join(base, "installs", "node", "24.22.3", "bin");
    mkdirSync(real, { recursive: true });
    symlinkSync("./24.22.3", join(base, "installs", "node", "24"));
    const viaLink = join(base, "installs", "node", "24", "bin");
    expect(filter(viaLink, [join(base, "installs")])).toBe(viaLink);
    expect(filter(viaLink, [real])).toBe(viaLink);
  });

  it.skipIf(sharedTemporaryFolder)("decides by the symlink target, as the sandbox does", () => {
    const base = scratch();
    const outside = join(base, "private", "bin");
    mkdirSync(outside, { recursive: true });
    mkdirSync(join(base, "workspace"));
    symlinkSync(outside, join(base, "workspace", "bin"));
    expect(filter(`${join(base, "workspace", "bin")}:/bin`, [join(base, "workspace")])).toBe("/bin");
    symlinkSync(join(base, "workspace"), join(base, "workspace-link"));
    const futureBin = join(base, "workspace-link", "node_modules", ".bin");
    expect(filter(`${futureBin}:/bin`, [join(base, "workspace")])).toBe(`${futureBin}:/bin`);
  });

  it.skipIf(sharedTemporaryFolder)("drops an existing folder that no grant and no minimal system rule covers", () => {
    const base = scratch();
    const vendorBin = join(base, "opt", "vendor", "bin");
    mkdirSync(vendorBin, { recursive: true });
    expect(filter(`${vendorBin}:/usr/libexec:/bin`, [])).toBe("/usr/libexec:/bin");
  });

  it("drops entries under extra denied roots", () => {
    const base = scratch();
    const runnerState = join(base, "runner-state", "bin");
    mkdirSync(runnerState, { recursive: true });
    expect(filter(`${runnerState}:/bin`, [], [join(base, "runner-state")])).toBe("/bin");
  });

  it("leaves relative and empty entries to the shell", () => {
    expect(filter("node_modules/.bin::/bin", [])).toBe("node_modules/.bin::/bin");
  });

  it("keeps entries under the other system folders that Codex lets commands read", () => {
    const path = "/usr/local/lib/acme/bin:/opt/homebrew/lib/acme/bin:/usr/share/acme/bin:/System/Library/Frameworks/Acme.framework/bin:/bin";
    expect(filter(path, [])).toBe(path);
  });

  it("keeps entries under /Applications and the shared temporary folders, which Codex also lets commands read", () => {
    const path = "/Applications/Acme.app/Contents/Resources/bin:/private/tmp/acme/bin:/private/var/tmp/acme/bin:/bin";
    expect(filter(path, [])).toBe(path);
  });

  it("lets the most specific root decide, as the Codex rules do", () => {
    const base = scratch();
    const state = join(base, "workspace", ".state", "bin");
    const tools = join(base, "home", "tools", "bin");
    mkdirSync(state, { recursive: true });
    mkdirSync(tools, { recursive: true });
    expect(filter(`${state}:/bin`, [join(base, "workspace")], [join(base, "workspace", ".state")])).toBe("/bin");
    expect(filter(`${tools}:/bin`, [join(base, "home", "tools")], [join(base, "home")])).toBe(`${tools}:/bin`);
  });
});

describe("codexSandboxReadablePath on other platforms", () => {
  it("leaves PATH as it is, because a denied entry answers ENOENT there", () => {
    const path = "/node_modules/.bin:/missing/bin:/System/Cryptexes/App/usr/bin:/bin";
    expect(codexSandboxReadablePath(path, [], [], "linux")).toBe(path);
    expect(codexSandboxReadablePath(path, [], [], "win32")).toBe(path);
  });
});

function onMacOS<T>(run: () => T): T {
  const original = Object.getOwnPropertyDescriptor(process, "platform")!;
  Object.defineProperty(process, "platform", { ...original, value: "darwin" });
  try { return run(); } finally { Object.defineProperty(process, "platform", original); }
}

describe.skipIf(process.platform === "win32")("Codex command PATH", () => {
  it("removes denied entries from the PATH of sandboxed commands", () => {
    const base = scratch();
    const workspace = join(base, "workspace");
    mkdirSync(workspace);
    mkdirSync(join(base, "codex-home"));
    const args = onMacOS(() => createIsolatedCodexAppServerArgs({
      HOME: join(base, "codex-home"), CODEX_HOME: join(base, "codex-home"), PAPERCLIP_WORKSPACE_CWD: workspace,
      PATH: [join(homedir(), ".npm", "_npx", "abc", "node_modules", ".bin"), join(workspace, "node_modules", ".bin"), "/usr/bin", "/bin"].join(":"),
    })).join("\n");
    expect(args).toContain(`PATH=${JSON.stringify([join(workspace, "node_modules", ".bin"), "/usr/bin", "/bin"].join(":"))}`);
  });

  it("leaves PATH alone for a remote target, whose Codex home is not on this machine", () => {
    const path = "/node_modules/.bin:/usr/local/go/bin:/bin";
    const args = onMacOS(() => createIsolatedCodexAppServerArgs({ HOME: "/remote/codex-home", CODEX_HOME: "/remote/codex-home", PATH: path }));
    expect(args.join("\n")).toContain(`PATH=${JSON.stringify(path)}`);
  });

  it("leaves PATH alone for a preconfigured HOME", () => {
    const codexHome = scratch();
    const path = "/node_modules/.bin:/opt/custom/bin:/bin";
    const args = onMacOS(() => createIsolatedCodexAppServerArgs({
      HOME: codexHome, CODEX_HOME: codexHome, PATH: path, PAPERCLIP_RUNNER_HOME_MODE: "preconfigured",
    }));
    expect(args.join("\n")).toContain(`PATH=${JSON.stringify(path)}`);
  });

  it("leaves PATH alone under an external sandbox", () => {
    const codexHome = scratch();
    const path = "/node_modules/.bin:/bin";
    const args = onMacOS(() => createIsolatedCodexAppServerArgs({ HOME: codexHome, CODEX_HOME: codexHome, PATH: path, PAPERCLIP_RUNNER_EXTERNAL_SANDBOX: "1" }));
    expect(args.join("\n")).toContain(`PATH=${JSON.stringify(path)}`);
  });
});
