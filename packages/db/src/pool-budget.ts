export type PaperclipProcessRole = "all" | "web" | "worker";

export type ProcessDatabasePoolBudgetSource =
  | "process_override"
  | "container_split"
  | "container_pool_max"
  | "database_pool_max"
  | "driver_default";

export interface ProcessDatabasePoolBudget {
  role: PaperclipProcessRole;
  webCount: number;
  workerCount: number;
  multiProcess: boolean;
  containerPoolMax: number | undefined;
  processPoolMaxOverride: number | undefined;
  resolvedMaxConnections: number | undefined;
  source: ProcessDatabasePoolBudgetSource;
}

const WEB_POOL_SHARE = 0.2;
const MIN_WEB_CONNECTIONS_PER_PROCESS = 2;

function parseProcessRole(env: NodeJS.ProcessEnv): PaperclipProcessRole {
  const raw = env.PAPERCLIP_PROCESS_ROLE?.trim().toLowerCase();
  if (raw === undefined || raw === "") return "all";
  if (raw === "all" || raw === "web" || raw === "worker") return raw;
  throw new Error(`PAPERCLIP_PROCESS_ROLE must be "all", "web", or "worker", got: ${env.PAPERCLIP_PROCESS_ROLE}`);
}

function parsePositiveInteger(env: NodeJS.ProcessEnv, name: string): number | undefined {
  const raw = env[name]?.trim();
  if (raw === undefined || raw === "") return undefined;
  if (!/^[1-9]\d*$/.test(raw)) {
    throw new Error(`${name} must be a positive integer, got: ${env[name]}`);
  }
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isSafeInteger(parsed)) {
    throw new Error(`${name} must be a positive integer, got: ${env[name]}`);
  }
  return parsed;
}

/**
 * Resolves this process's PostgreSQL pool size (`max`) from container and
 * process-level environment variables.
 *
 * - Single-process (`role === "all"`, `workerCount === 1`, no container cap):
 *   preserves `DATABASE_POOL_MAX` or leaves `undefined` for the driver default.
 * - Explicit `PAPERCLIP_PROCESS_DB_POOL_MAX`: always wins as a per-process cap.
 * - Multi-process (`role === "web" | "worker"` or `workerCount > 1`): divides
 *   `PAPERCLIP_CONTAINER_DB_POOL_MAX ?? DATABASE_POOL_MAX` across the container's
 *   processes (~20% reserved for `web` with a floor of 2 per web process when
 *   affordable, remaining ~80% split evenly across `workerCount` workers) so
 *   aggregate connections never exceed the container cap whenever
 *   `containerCap >= totalProcesses`.
 */
export function resolveProcessDatabasePoolBudget(
  env: NodeJS.ProcessEnv = process.env,
): ProcessDatabasePoolBudget {
  const role = parseProcessRole(env);
  const workerCount = parsePositiveInteger(env, "PAPERCLIP_WORKER_COUNT") ?? 1;
  const webCount = parsePositiveInteger(env, "PAPERCLIP_WEB_COUNT") ?? 1;
  const processPoolMaxOverride = parsePositiveInteger(env, "PAPERCLIP_PROCESS_DB_POOL_MAX");
  const explicitContainerPoolMax = parsePositiveInteger(env, "PAPERCLIP_CONTAINER_DB_POOL_MAX");
  const databasePoolMax = parsePositiveInteger(env, "DATABASE_POOL_MAX");
  const containerPoolMax = explicitContainerPoolMax ?? databasePoolMax;
  const multiProcess = role !== "all" || workerCount > 1;

  if (processPoolMaxOverride !== undefined) {
    return {
      role,
      webCount,
      workerCount,
      multiProcess,
      containerPoolMax,
      processPoolMaxOverride,
      resolvedMaxConnections: processPoolMaxOverride,
      source: "process_override",
    };
  }

  if (containerPoolMax === undefined) {
    return {
      role,
      webCount,
      workerCount,
      multiProcess,
      containerPoolMax: undefined,
      processPoolMaxOverride: undefined,
      resolvedMaxConnections: undefined,
      source: "driver_default",
    };
  }

  if (!multiProcess) {
    return {
      role,
      webCount,
      workerCount,
      multiProcess: false,
      containerPoolMax,
      processPoolMaxOverride: undefined,
      resolvedMaxConnections: containerPoolMax,
      source: explicitContainerPoolMax !== undefined ? "container_pool_max" : "database_pool_max",
    };
  }

  if (role === "all") {
    return {
      role,
      webCount,
      workerCount,
      multiProcess: true,
      containerPoolMax,
      processPoolMaxOverride: undefined,
      resolvedMaxConnections: Math.max(1, Math.floor(containerPoolMax / workerCount)),
      source: "container_split",
    };
  }

  const totalProcesses = webCount + workerCount;
  let webPerProcess: number;
  let workerPerProcess: number;
  if (containerPoolMax < totalProcesses) {
    webPerProcess = 1;
    workerPerProcess = 1;
  } else {
    const targetWebTotal = Math.max(
      webCount * MIN_WEB_CONNECTIONS_PER_PROCESS,
      Math.floor(containerPoolMax * WEB_POOL_SHARE),
    );
    const boundedWebTotal = Math.min(targetWebTotal, containerPoolMax - workerCount);
    webPerProcess = Math.max(1, Math.floor(boundedWebTotal / webCount));
    const remainingForWorkers = containerPoolMax - webPerProcess * webCount;
    workerPerProcess = Math.max(1, Math.floor(remainingForWorkers / workerCount));
  }

  return {
    role,
    webCount,
    workerCount,
    multiProcess: true,
    containerPoolMax,
    processPoolMaxOverride: undefined,
    resolvedMaxConnections: role === "web" ? webPerProcess : workerPerProcess,
    source: "container_split",
  };
}

export function resolveProcessDatabasePoolMax(
  env: NodeJS.ProcessEnv = process.env,
): number | undefined {
  return resolveProcessDatabasePoolBudget(env).resolvedMaxConnections;
}
