import fs from "node:fs/promises";
import path from "node:path";
import { and, eq, isNotNull, isNull, sql } from "drizzle-orm";
import { agentFileRoots, agentInstructionHeads, agents, executionWorkspaces, heartbeatRuns, providerTraceRecords, type Db } from "@paperclipai/db";
import type { Config } from "../config.js";
import { isValidLocalEncryptedMasterKey } from "../secrets/local-encrypted-provider.js";
import { agentInstructionsBundleMode, resolveManagedInstructionsRoot } from "./agent-instructions.js";
import { skillInstallationMaintenance } from "./skill-installation-maintenance.js";
import { hasLocalNativeHarnessObligations } from "./native-runtime/native-harness-backup-migration.js";
import { findLocalNativeControllerObligation } from "./native-runtime/native-controller-migration.js";
import { hasUnsettledLocalInstructionCopies } from "./agent-instruction-copy-preservation.js";
import { hasLocalRuntimeSkillObligations, preserveLocalRuntimeSkillObligations } from "./native-runtime/runtime-skill-preservation.js";
import { describeLocalWorkspaceDependency, localWorkspaceDependencyWhere } from "./local-workspace-dependencies.js";
import { initializeDurableAgentFiles } from "./agent-file-durability.js";

import { ephemeralServerEnabled } from "./ephemeral-server-mode.js";
import { volumeFreeControllerStateOwned } from "./native-runtime/volume-free-controller-state.js";
import { logger } from "../middleware/logger.js";

export { ephemeralServerEnabled };

export function resolveValidatedDirectDatabaseUrl(
  databaseUrl: string | undefined,
  candidateUrl: string | undefined,
): string | undefined {
  if (!databaseUrl?.trim() || !candidateUrl?.trim()) return undefined;
  let runtime: URL, listener: URL;
  try {
    runtime = new URL(databaseUrl);
    listener = new URL(candidateUrl);
  } catch {
    return undefined;
  }
  const runtimeHost = runtime.searchParams.get("host") || runtime.hostname;
  const listenerHost = listener.searchParams.get("host") || listener.hostname;
  const runtimePort = runtime.searchParams.get("port") || runtime.port || "5432";
  const listenerPort = listener.searchParams.get("port") || listener.port || "5432";
  if (![runtime, listener].every(url => ["postgres:", "postgresql:"].includes(url.protocol))
    || runtime.username !== listener.username
    || runtime.password !== listener.password
    || runtime.pathname !== listener.pathname
    || runtimePort !== listenerPort
    || runtime.searchParams.get("hostaddr") !== listener.searchParams.get("hostaddr")
    || runtime.searchParams.get("dbname") !== listener.searchParams.get("dbname")
    || runtime.searchParams.get("user") !== listener.searchParams.get("user")
    || runtime.searchParams.get("password") !== listener.searchParams.get("password")
    || !runtimeHost
    || !listenerHost
    || runtimeHost.replace(/-pooler(?=\.)/, "") !== listenerHost
    || /pooler|pgbouncer/i.test(listenerHost)) {
    return undefined;
  }
  return listener.href;
}

/** Validate before consumers can generate a replacement local identity. Error
 * messages name settings only, never credential values or connection URLs. */
export function assertEphemeralServerConfig(config: Pick<Config, "databaseUrl" | "storageProvider">, env = process.env,
  options: { allowMissingListener?: boolean } = {}): string | null {
  if (env.PAPERCLIP_EPHEMERAL_SERVER !== "true") return null;
  const refuse = (reason: string): never => { throw new Error(`Volume-free server configuration: ${reason}`); };
  if (config.storageProvider !== "s3" || env.PAPERCLIP_DURABLE_AGENT_FILES !== "true" || env.PAPERCLIP_SHARED_UI_ASSETS !== "true") {
    refuse("shared S3 storage, durable agent files and shared UI assets are required");
  }
  if (!env.PAPERCLIP_SECRETS_MASTER_KEY || !isValidLocalEncryptedMasterKey(env.PAPERCLIP_SECRETS_MASTER_KEY)) {
    refuse("a stable PAPERCLIP_SECRETS_MASTER_KEY is required");
  }
  if ((env.PAPERCLIP_DECISION_SIGNING_SECRET?.trim().length ?? 0) < 32) {
    refuse("a stable PAPERCLIP_DECISION_SIGNING_SECRET of at least 32 characters is required; preserve the existing decision key during migration");
  }
  let runtime: URL;
  const waiveListener = options.allowMissingListener === true && !env.PAPERCLIP_DATABASE_LISTEN_URL?.trim();
  const runtimeRequired = waiveListener ? "an external postgres DATABASE_URL is required"
    : "external DATABASE_URL and PAPERCLIP_DATABASE_LISTEN_URL are required";
  try { runtime = new URL(config.databaseUrl ?? ""); }
  catch { return refuse(runtimeRequired); }
  if (waiveListener) {
    if (!["postgres:", "postgresql:"].includes(runtime.protocol)) refuse(runtimeRequired);
    return null;
  }
  try { new URL(env.PAPERCLIP_DATABASE_LISTEN_URL ?? ""); }
  catch { return refuse("external DATABASE_URL and PAPERCLIP_DATABASE_LISTEN_URL are required"); }
  const validated = resolveValidatedDirectDatabaseUrl(config.databaseUrl, env.PAPERCLIP_DATABASE_LISTEN_URL);
  if (!validated) {
    refuse("PAPERCLIP_DATABASE_LISTEN_URL must be a direct connection to the same database using the runtime role");
  }
  return validated!;
}

/** Findings that describe work in progress when a server stopped, not data
 * waiting on a volume to be migrated. Every volume-free server that stops
 * during a run leaves some of them behind. Runtime skill assets are not in
 * this set: the server first copies the bundles still on this filesystem
 * (settleRuntimeSkillObligations), and waives only the ones not here. */
const interruptedRunBlockers: ReadonlySet<string> = new Set([
  "native_harness_backups_require_migration",
  "local_instruction_copies_require_settlement",
]);

export const RUNTIME_SKILL_ASSETS_BLOCKER = "runtime_skill_assets_require_migration";

/** Runtime skill bundles admitted before Core saved them at admission
 * (Nov 2026) can still be retained by old runs. Copy the ones this filesystem
 * holds into durable storage now. A bundle whose files are not here cannot be
 * saved by refusing to start: on a filesystem with the volume-free owner
 * marker there is no volume to read it from, and a volume-free stack never
 * gets its volume back. Refusing would keep the stack down on every restart
 * (staging, 2026-11-18: twelve days of failed deploys, then an outage). */
async function settleRuntimeSkillObligations(db: Db, owned: () => Promise<boolean>) {
  let outcome: Awaited<ReturnType<typeof preserveLocalRuntimeSkillObligations>>;
  try { outcome = await preserveLocalRuntimeSkillObligations(db); }
  catch (error) {
    logger.warn({ err: error }, "Volume-free server could not save retained runtime skill bundles to durable storage");
    return false;
  }
  if (outcome.bundles) logger.info({ bundles: outcome.bundles }, "Volume-free server saved retained runtime skill bundles to durable storage");
  // The copy pass visited every obligation, so its result is the answer.
  if (!outcome.unsaved.length) return true;
  if (!await owned()) return false;
  logger.warn({ blockers: [RUNTIME_SKILL_ASSETS_BLOCKER], runs: outcome.unsaved.length },
    "Volume-free server is starting over runtime skill bundles that never reached durable storage; restart recovery owns those runs");
  return true;
}

export const AGENT_FILES_BLOCKER = "agent_files_require_migration";

const agentsWithoutFileRoot = (db: Db, adapterType?: string) => db.select({ id: agents.id, companyId: agents.companyId, name: agents.name, adapterConfig: agents.adapterConfig })
  .from(agents).leftJoin(agentFileRoots, and(eq(agentFileRoots.companyId, agents.companyId), eq(agentFileRoots.agentId, agents.id)))
  .where(and(isNull(agentFileRoots.agentId), adapterType === undefined ? undefined : eq(agents.adapterType, adapterType)));

const instructionConfigKeys = ["instructionsBundleMode", "instructionsRootPath", "instructionsEntryFile", "instructionsFilePath"];

/** True only when nothing the agent-files migration would adopt exists for
 * this agent: no saved instructions configuration, no instruction revision in
 * the database, and no file in its local agent directory (instructions,
 * adoption markers or receipts). The owner marker covers only the runner
 * state directory, so this directory is checked on its own. */
async function agentHoldsNoFiles(db: Db, agent: { id: string; companyId: string; name: string; adapterConfig: Record<string, unknown> | null }) {
  const config = agent.adapterConfig ?? {};
  if (instructionConfigKeys.some(key => config[key] !== undefined && config[key] !== null)) return false;
  const [revision] = await db.select({ agentId: agentInstructionHeads.agentId }).from(agentInstructionHeads)
    .where(and(eq(agentInstructionHeads.companyId, agent.companyId), eq(agentInstructionHeads.agentId, agent.id))).limit(1);
  if (revision) return false;
  const directory = path.dirname(resolveManagedInstructionsRoot(agent));
  const entries = await fs.readdir(directory, { recursive: true, withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return [];
    throw error;
  });
  return entries.every(entry => entry.isDirectory());
}

/** Headless agents created before their creation path initialized durable
 * files (Dec 2026) have no file root. A headless agent created that way never
 * saved files: the headless adapter has no instructions bundle, and a
 * volume-free server requires durable agent files, so any file write would
 * have created the root. Give such an agent the empty root its creation
 * should have committed, instead of refusing every restart (production,
 * 2026-12-11). An agent with any saved instructions or local files, for
 * example one switched to headless after it saved files, and every other
 * agent without a root, still needs the agent-files migration. */
async function settleHeadlessAgentFileRoots(db: Db) {
  try {
    let settled = 0;
    for (const agent of await agentsWithoutFileRoot(db, "headless")) {
      if (!await agentHoldsNoFiles(db, agent)) continue;
      await initializeDurableAgentFiles(db, agent);
      settled += 1;
    }
    if (settled) logger.info({ agents: settled }, "Volume-free server gave headless agents their empty durable file root");
    return (await agentsWithoutFileRoot(db).limit(1)).length === 0;
  } catch (error) {
    logger.warn({ err: error }, "Volume-free server could not give headless agents their durable file root");
    return false;
  }
}

/** A readiness gate, not a periodic scan. Existing volume data is adopted by
 * the owning maintenance commands before removal. It copies only retained
 * runtime skill bundles still on this filesystem, and it writes only the empty
 * file roots that headless agents were created without. */
export async function assertEphemeralServerData(db: Db) {
  if (!ephemeralServerEnabled()) return;
  const eligibility = await readEphemeralServerDataEligibility(db, { purpose: "startup" });
  const { controller, workspace } = eligibility;
  let blockers = eligibility.blockers;
  let ownedMarker: Promise<boolean> | undefined;
  const owned = () => ownedMarker ??= volumeFreeControllerStateOwned();
  if (blockers.includes(RUNTIME_SKILL_ASSETS_BLOCKER) && await settleRuntimeSkillObligations(db, owned)) {
    blockers = blockers.filter(blocker => blocker !== RUNTIME_SKILL_ASSETS_BLOCKER);
  }
  if (blockers.includes(AGENT_FILES_BLOCKER) && await owned() && await settleHeadlessAgentFileRoots(db)) {
    blockers = blockers.filter(blocker => blocker !== AGENT_FILES_BLOCKER);
  }
  // Run state that never reached durable storage needs migration only while
  // it can still be on a volume. Once this filesystem carries the volume-free
  // owner marker there is no volume: the state was written by a volume-free
  // server, this one or a predecessor that stopped mid-run, and refusing to
  // start cannot bring it back. It would only keep every restart from
  // starting again. Restart recovery owns those runs; start and say so.
  // Configuration that would write new data to the local disk stays refused.
  const interrupted = blockers.filter(blocker => interruptedRunBlockers.has(blocker));
  if (interrupted.length && await owned()) {
    blockers = blockers.filter(blocker => !interruptedRunBlockers.has(blocker));
    logger.warn({ blockers: interrupted },
      "Volume-free server is starting over run state that never reached durable storage; restart recovery owns those runs");
  }
  if (!blockers.length) return;
  const detail = (blocker: string) => blocker === "native_controllers_require_migration" && controller
    ? `${blocker} (run ${controller.runId} on task ${controller.issueId}: controller state at ${controller.source} is not proven by the database, and this filesystem has no volume-free owner marker, so it may be the only copy of that run's progress; adopt it with the native controller migration before starting a volume-free server)`
    : blocker === "workspaces_require_migration" && workspace ? `${blocker} (workspace ${workspace.id}: ${workspace.reason})`
    : blocker;
  throw new Error(`Volume-free server data is not eligible: ${blockers.map(detail).join(", ")}`);
}

const failedCheckCode = (error: unknown) => {
  const message = error instanceof Error ? error.message : "";
  if (/^[a-z_]{1,80}$/.test(message)) return `:${message}`;
  if (error instanceof SyntaxError) return ":invalid_source_json";
  const errno = (error as { code?: unknown } | null)?.code;
  return typeof errno === "string" && /^E[A-Z]{2,20}$/.test(errno) ? `:source_${errno.toLowerCase()}` : "";
};

export async function readEphemeralServerDataEligibility(db: Db, options: { purpose?: "migration" | "startup" } = {}) {
  const blockers: string[] = [];
  const check = async (area: string, blocker: string, inspect: () => Promise<boolean>) => {
    try {
      if (await inspect()) blockers.push(blocker);
    } catch (error) {
      logger.warn({ err: error, blocker }, "Volume-free data eligibility check failed");
      blockers.push(`${area}_check_failed${failedCheckCode(error)}`);
    }
  };
  await check("agent_files", AGENT_FILES_BLOCKER, async () => {
    const [missingFiles] = await agentsWithoutFileRoot(db).limit(1);
    return Boolean(missingFiles);
  });
  await check("local_instruction_copies", "local_instruction_copies_require_settlement", () => hasUnsettledLocalInstructionCopies(db));
  // Only inspect configuration here; filesystem reads must never adopt an
  // empty directory on the replacement machine as the old server's content.
  await check("agent_instructions", "external_agent_instructions", async () => {
    const configured = await db.select({ id: agents.id, companyId: agents.companyId, name: agents.name, adapterConfig: agents.adapterConfig }).from(agents);
    return configured.some(agent => agentInstructionsBundleMode(agent) === "external");
  });
  const found: {
    controller: Awaited<ReturnType<typeof findLocalNativeControllerObligation>>;
    workspace: { id: string; reason: string } | null;
  } = { controller: null, workspace: null };
  await check("workspaces", "workspaces_require_migration", async () => {
    const [localWorkspace] = await db.select({ id: executionWorkspaces.id, companyId: executionWorkspaces.companyId,
      providerType: executionWorkspaces.providerType, metadata: executionWorkspaces.metadata }).from(executionWorkspaces)
      .where(localWorkspaceDependencyWhere(db)).orderBy(executionWorkspaces.id).limit(1);
    if (!localWorkspace) return false;
    // Name the first refused row so an operator can act on it. The reason is
    // only a hint: it never decides eligibility and a lookup failure keeps the refusal.
    const reason = await describeLocalWorkspaceDependency(db, localWorkspace).catch(() => "owner check unavailable");
    found.workspace = { id: localWorkspace.id, reason };
    return true;
  });
  await check("run_logs", "run_logs_require_migration", async () => {
    const [localLog] = await db.select({ id: heartbeatRuns.id }).from(heartbeatRuns).where(and(
      eq(heartbeatRuns.logStore, "local_file"), isNotNull(heartbeatRuns.logRef),
    )).limit(1);
    return Boolean(localLog);
  });
  await check("provider_traces", "provider_traces_require_migration", async () => {
    const [localTrace] = await db.select({ id: providerTraceRecords.id }).from(providerTraceRecords).where(and(
      isNull(providerTraceRecords.deletedAt), sql`${providerTraceRecords.traceRef} not like 's3-segments-v1:%'`,
    )).limit(1);
    return Boolean(localTrace);
  });
  await check("native_harness_backups", "native_harness_backups_require_migration", () => hasLocalNativeHarnessObligations(db));
  await check("native_controllers", "native_controllers_require_migration", async () => {
    found.controller = await findLocalNativeControllerObligation(db);
    return Boolean(found.controller);
  });
  await check("runtime_skill_assets", RUNTIME_SKILL_ASSETS_BLOCKER, () => hasLocalRuntimeSkillObligations(db));
  await check("skills", "skills_require_migration", async () => {
    const skills = skillInstallationMaintenance(db);
    let after: string | undefined;
    for (;;) {
      const page = await skills.eligibility({ after, limit: 50, purpose: options.purpose });
      if (page.results.some(skill => skill.status !== "version_backed" && skill.status !== "source_unavailable")) return true;
      if (page.inspected < 50 || !page.after) return false;
      after = page.after;
    }
  });
  return { eligible: blockers.length === 0, blockers, controller: found.controller, workspace: found.workspace };
}
