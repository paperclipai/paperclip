import fs from "node:fs";
import path from "node:path";
import { createServer } from "node:net";
import * as p from "@clack/prompts";
import pc from "picocolors";
import { Option, type Command } from "commander";
import { type Company } from "@paperclipai/shared";
import { paperclip, type ChannelView } from "@paperclipai/shared/sdk";
import { PaperclipApiClient } from "../client/http.js";
import { readContext, setCurrentProfile, upsertProfile } from "../client/context.js";
import {
  expandHomePrefix,
  resolveDefaultConfigPath,
  resolveDefaultContextPath,
  resolvePaperclipHomeDir,
  resolvePaperclipInstanceId,
} from "../config/home.js";
import { readConfig } from "../config/store.js";
import { detectGitWorkspaceInfo } from "./git-workspace.js";
import { runCommand, type StartedServer } from "./run.js";
import { resolveTestDriveServerPort } from "./test-drive.js";

export const UP_BIND_MODES = ["loopback", "tailnet", "lan"] as const;
export type UpBindMode = (typeof UP_BIND_MODES)[number];

export interface UpOptions {
  local?: boolean;
  dataDir?: string;
  port?: number | string;
  bind?: UpBindMode;
  companyName?: string;
  context?: boolean;
}

export type UpApi = Pick<PaperclipApiClient, "get" | "post">;

export interface UpBootstrapResult {
  reused: boolean;
  company: Company;
  issuePrefix: string;
  channel: ChannelView | null;
}

export interface UpDependencies {
  run: typeof runCommand;
  createApi: (apiBase: string) => UpApi;
  ensureGeneralChannel: (apiBase: string, companyId: string) => Promise<ChannelView | null>;
  updateContext: (input: {
    apiBase: string;
    companyId: string;
    contextPath?: string;
  }) => string;
}

export function deriveCompanyIssuePrefix(companyName: string): string {
  const cleaned = companyName
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, "");
  if (cleaned.length >= 3) {
    return cleaned.slice(0, 3);
  }
  if (cleaned.length > 0) {
    return cleaned.padEnd(3, "P");
  }
  return "PAP";
}

export function resolveUpCompanyName(options: Pick<UpOptions, "companyName" | "local">, cwd = process.cwd()): string {
  const explicit = options.companyName?.trim();
  if (explicit) return explicit;
  if (options.local) {
    const git = detectGitWorkspaceInfo(cwd);
    const root = git?.root ?? path.resolve(cwd);
    const base = path.basename(root).trim();
    if (base) return base;
  }
  return "Workspace";
}

export function checkLocalGitignore(workspaceRoot: string): {
  isGitRepo: boolean;
  ignored: boolean;
  gitignorePath: string;
} {
  const git = detectGitWorkspaceInfo(workspaceRoot);
  const gitignorePath = path.join(workspaceRoot, ".gitignore");
  if (!git) {
    return { isGitRepo: false, ignored: true, gitignorePath };
  }
  if (!fs.existsSync(gitignorePath)) {
    return { isGitRepo: true, ignored: false, gitignorePath };
  }
  const content = fs.readFileSync(gitignorePath, "utf8");
  const lines = content.split(/\r?\n/).map((line) => line.trim());
  const ignored = lines.some(
    (line) =>
      !line.startsWith("#") &&
      (line === ".paperclip" ||
        line === ".paperclip/" ||
        line === "/.paperclip" ||
        line === "/.paperclip/" ||
        line === ".paperclip/board" ||
        line === ".paperclip/board/"),
  );
  return { isGitRepo: true, ignored, gitignorePath };
}

async function checkPortAvailable(port: number, host = "127.0.0.1"): Promise<boolean> {
  return await new Promise<boolean>((resolve) => {
    const server = createServer();
    server.unref();
    server.once("error", () => resolve(false));
    server.listen(port, host, () => {
      server.close(() => resolve(true));
    });
  });
}

function parseExplicitPort(raw: number | string | undefined): number | undefined {
  if (raw === undefined) return undefined;
  const num = typeof raw === "number" ? raw : Number.parseInt(String(raw).trim(), 10);
  if (!Number.isInteger(num) || num < 1 || num > 65535) {
    throw new Error(`Invalid --port "${String(raw)}": expected an integer between 1 and 65535.`);
  }
  return num;
}

export async function prepareUpEnvironment(
  options: UpOptions,
  cwd = process.cwd(),
): Promise<{
  dataDir: string;
  workspaceRoot: string | null;
  contextPath: string;
  port: number;
  bind: UpBindMode;
  gitignoreMissing: boolean;
}> {
  if (options.local && options.dataDir?.trim()) {
    throw new Error("--local and --data-dir cannot be combined.");
  }

  const bind: UpBindMode = options.bind ?? "loopback";
  if (!UP_BIND_MODES.includes(bind)) {
    throw new Error(`Invalid --bind "${String(bind)}": expected one of ${UP_BIND_MODES.join(", ")}.`);
  }

  let workspaceRoot: string | null = null;
  let dataDir: string;
  let contextPath: string;

  if (options.local) {
    const git = detectGitWorkspaceInfo(cwd);
    workspaceRoot = git?.root ?? path.resolve(cwd);
    dataDir = path.join(workspaceRoot, ".paperclip", "board");
    contextPath = path.join(workspaceRoot, ".paperclip", "context.json");
    process.env.PAPERCLIP_HOME = dataDir;
    process.env.PAPERCLIP_INSTANCE_ID = "default";
    process.env.PAPERCLIP_CONFIG = resolveDefaultConfigPath("default");
    process.env.PAPERCLIP_CONTEXT = contextPath;
  } else if (options.dataDir?.trim()) {
    dataDir = path.resolve(expandHomePrefix(options.dataDir.trim()));
    process.env.PAPERCLIP_HOME = dataDir;
    const instanceId = resolvePaperclipInstanceId();
    process.env.PAPERCLIP_INSTANCE_ID = instanceId;
    process.env.PAPERCLIP_CONFIG = resolveDefaultConfigPath(instanceId);
    contextPath = process.env.PAPERCLIP_CONTEXT?.trim()
      ? path.resolve(process.env.PAPERCLIP_CONTEXT.trim())
      : resolveDefaultContextPath();
    process.env.PAPERCLIP_CONTEXT = contextPath;
  } else {
    dataDir = resolvePaperclipHomeDir();
    const instanceId = resolvePaperclipInstanceId();
    process.env.PAPERCLIP_INSTANCE_ID = instanceId;
    process.env.PAPERCLIP_CONFIG = process.env.PAPERCLIP_CONFIG?.trim() || resolveDefaultConfigPath(instanceId);
    contextPath = process.env.PAPERCLIP_CONTEXT?.trim()
      ? path.resolve(process.env.PAPERCLIP_CONTEXT.trim())
      : resolveDefaultContextPath();
    process.env.PAPERCLIP_CONTEXT = contextPath;
  }

  process.env.PAPERCLIP_OPEN_ON_LISTEN = "false";
  process.env.PAPERCLIP_BIND = bind;
  if (bind === "loopback") {
    process.env.PAPERCLIP_DEPLOYMENT_MODE = "local_trusted";
    process.env.PAPERCLIP_DEPLOYMENT_EXPOSURE = "private";
    process.env.HOST = "127.0.0.1";
  }

  const explicitPort = parseExplicitPort(options.port);
  let port: number;
  if (explicitPort !== undefined) {
    if (!(await checkPortAvailable(explicitPort))) {
      throw new Error(`Port ${explicitPort} is already in use.`);
    }
    port = explicitPort;
  } else {
    let preferredPort = 3100;
    try {
      preferredPort = readConfig(process.env.PAPERCLIP_CONFIG)?.server.port ?? preferredPort;
    } catch {
      // Doctor handles invalid config diagnostics on startup.
    }
    port = await resolveTestDriveServerPort(preferredPort);
  }
  process.env.PORT = String(port);

  const gitignoreCheck = workspaceRoot ? checkLocalGitignore(workspaceRoot) : null;
  const gitignoreMissing = Boolean(gitignoreCheck?.isGitRepo && !gitignoreCheck.ignored);

  return {
    dataDir,
    workspaceRoot,
    contextPath,
    port,
    bind,
    gitignoreMissing,
  };
}

export async function bootstrapUpBoard(input: {
  api: UpApi;
  apiBase: string;
  companyName: string;
  ensureGeneralChannel: (apiBase: string, companyId: string) => Promise<ChannelView | null>;
}): Promise<UpBootstrapResult> {
  const companies = (await input.api.get<Company[]>("/api/companies")) ?? [];
  const activeCompanies = companies.filter((c) => c.status !== "archived");
  let company = activeCompanies[0];
  let reused = true;

  if (!company) {
    reused = false;
    const created = await input.api.post<Company>("/api/companies", {
      name: input.companyName,
    });
    if (!created) {
      throw new Error("Paperclip returned no result while creating the default company.");
    }
    company = created;
  }

  const issuePrefix =
    typeof company.issuePrefix === "string" && company.issuePrefix.trim().length > 0
      ? company.issuePrefix.trim()
      : deriveCompanyIssuePrefix(company.name);

  const channel = await input.ensureGeneralChannel(input.apiBase, company.id);
  return { reused, company, issuePrefix, channel };
}

function formatReadyUrl(server: StartedServer): string {
  const rawHost =
    server.host === "0.0.0.0" || server.host === "::" || server.host === "[::]"
      ? "127.0.0.1"
      : server.host;
  const host = rawHost.includes(":") && !rawHost.startsWith("[") ? `[${rawHost}]` : rawHost;
  return `http://${host}:${server.listenPort}`;
}

export function formatUpReadyBanner(input: {
  url: string;
  companyName: string;
  issuePrefix: string;
  deploymentMode: string;
  dataDir: string;
  contextUpdated: boolean;
  contextPath: string;
  companyId: string;
}): string[] {
  const lines = [
    `Paperclip ready at ${input.url} (Company: ${input.companyName} [${input.issuePrefix}], mode: ${input.deploymentMode})`,
    `Channel: #general | Data: ${input.dataDir}`,
    input.contextUpdated
      ? `Context: ${input.contextPath} (company=${input.companyId})`
      : `Context: skipped (--no-context)`,
    `Next: pc post general "Hello board"  |  pc tasks create general "First task"`,
  ];
  return lines;
}

const defaultUpDependencies: UpDependencies = {
  run: runCommand,
  createApi: (apiBase) => new PaperclipApiClient({ apiBase }),
  ensureGeneralChannel: async (apiBase, companyId) => {
    const client = paperclip({ apiBase, company: companyId });
    return await client.channels.ensure("general");
  },
  updateContext: ({ apiBase, companyId, contextPath }) => {
    const existing = readContext(contextPath);
    const targetProfile = existing.currentProfile || "default";
    upsertProfile(
      targetProfile,
      {
        apiBase,
        companyId,
      },
      contextPath,
    );
    setCurrentProfile(targetProfile, contextPath);
    return contextPath ?? resolveDefaultContextPath();
  },
};

export async function upCommand(
  options: UpOptions,
  dependencies: UpDependencies = defaultUpDependencies,
  cwd = process.cwd(),
): Promise<void> {
  const dataDir = resolvePaperclipHomeDir();
  const companyName = resolveUpCompanyName(options, cwd);
  const contextPath = process.env.PAPERCLIP_CONTEXT ?? resolveDefaultContextPath();
  const bind: UpBindMode = options.bind ?? "loopback";
  const skipContext = options.context === false;

  if (options.local) {
    const git = detectGitWorkspaceInfo(cwd);
    const root = git?.root ?? path.resolve(cwd);
    const check = checkLocalGitignore(root);
    if (check.isGitRepo && !check.ignored) {
      p.log.warn(
        `Local board state lives at ${path.join(root, ".paperclip", "board")} — add ".paperclip/" to ${check.gitignorePath} to keep it out of git.`,
      );
    }
  }

  await dependencies.run({
    repair: true,
    yes: true,
    bind,
    installService: false,
    skipServiceManagerCheck: Boolean(options.local || options.dataDir?.trim()),
    introLabel: "paperclipai up",
    afterStart: async (server) => {
      const url = formatReadyUrl(server);
      const api = dependencies.createApi(url);
      const result = await bootstrapUpBoard({
        api,
        apiBase: url,
        companyName,
        ensureGeneralChannel: dependencies.ensureGeneralChannel,
      });

      let savedContextPath = contextPath;
      if (!skipContext) {
        savedContextPath = dependencies.updateContext({
          apiBase: url,
          companyId: result.company.id,
          contextPath,
        });
      }

      const config = readConfig(process.env.PAPERCLIP_CONFIG);
      const mode = config?.server.deploymentMode ?? (bind === "loopback" ? "local_trusted" : "authenticated");
      const bannerLines = formatUpReadyBanner({
        url,
        companyName: result.company.name,
        issuePrefix: result.issuePrefix,
        deploymentMode: mode,
        dataDir,
        contextUpdated: !skipContext,
        contextPath: savedContextPath,
        companyId: result.company.id,
      });

      console.log("");
      for (const line of bannerLines) {
        console.log(pc.green(line));
      }
    },
  });
}

export function registerUpCommand(
  program: Command,
  dependencies: UpDependencies = defaultUpDependencies,
): void {
  program
    .command("up")
    .description("Start a ready-to-use local Paperclip board with zero prompts or LLM keys")
    .option("--local", "Store board state in <git-root-or-cwd>/.paperclip/board")
    .option("-d, --data-dir <path>", "Paperclip data directory root")
    .option("-p, --port <port>", "Server listen port (defaults to 3100 or next free port)")
    .addOption(
      new Option("--bind <mode>", "Reachability preset (loopback, tailnet, lan)")
        .choices(UP_BIND_MODES)
        .default("loopback"),
    )
    .option("--company-name <name>", "Initial company name when bootstrapping a fresh board")
    .option("--no-context", "Do not update local CLI context with the started board URL and company")
    .action(async (options: UpOptions) => {
      await upCommand(options, dependencies);
    });
}
