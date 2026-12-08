import os from "node:os";
import type { AdapterModel } from "@paperclipai/adapter-utils";
import { asString, parseJson, parseObject, runChildProcess } from "@paperclipai/adapter-utils/server-utils";
import { firstNonEmptyLine } from "@paperclipai/adapter-utils/text-utils";
import { models as fallbackModels } from "../index.js";
import { buildCopilotHeadlessEnv } from "./env.js";

const MODELS_CACHE_TTL_MS = 10 * 60_000;
const FAILURE_CACHE_TTL_MS = 15_000;
const DISCOVERY_TIMEOUT_SEC = 20;
const DISCOVERY_GRACE_SEC = 3;
const NEW_SESSION_REQUEST_ID = 2;

const UNUSABLE_ENABLEMENT = new Set(["disabled", "unconfigured"]);

function buildAcpDiscoveryInput(cwd: string): string {
  const requests = [
    { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: 1, clientCapabilities: {} } },
    { jsonrpc: "2.0", id: NEW_SESSION_REQUEST_ID, method: "session/new", params: { cwd, mcpServers: [] } },
  ];
  return `${requests.map((request) => JSON.stringify(request)).join("\n")}\n`;
}

export function toCopilotAdapterModels(availableModels: unknown): AdapterModel[] {
  const seen = new Set<string>();
  const models: AdapterModel[] = [];
  for (const entry of Array.isArray(availableModels) ? availableModels : []) {
    const record = parseObject(entry);
    const id = asString(record.modelId, "").trim();
    if (!id || seen.has(id)) continue;
    const enablement = asString(parseObject(record._meta).copilotEnablement, "").toLowerCase();
    if (UNUSABLE_ENABLEMENT.has(enablement)) continue;
    seen.add(id);
    models.push({ id, label: asString(record.name, "").trim() || id });
  }
  return models;
}

interface AcpModelsOutcome {
  models: AdapterModel[];
  errorMessage: string | null;
}

export function parseCopilotAcpModels(stdout: string): AcpModelsOutcome {
  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line.startsWith("{")) continue;
    const frame = parseJson(line);
    if (!frame || frame.id !== NEW_SESSION_REQUEST_ID || "method" in frame) continue;
    const models = toCopilotAdapterModels(parseObject(parseObject(frame.result).models).availableModels);
    const errorMessage = asString(parseObject(frame.error).message, "").trim() || null;
    return { models, errorMessage };
  }
  return { models: [], errorMessage: null };
}

function resolveCopilotCommand(input: unknown): string {
  const override = process.env.PAPERCLIP_COPILOT_COMMAND?.trim();
  return asString(input, override || "copilot");
}

export async function discoverCopilotModels(
  input: { command?: unknown; env?: Record<string, string>; timeoutSec?: number } = {},
): Promise<AdapterModel[]> {
  const command = resolveCopilotCommand(input.command);
  const cwd = os.tmpdir();
  const result = await runChildProcess(
    `copilot-models-${Date.now()}-${Math.random().toString(16).slice(2)}`,
    command,
    ["--acp"],
    {
      cwd,
      env: buildCopilotHeadlessEnv(input.env ?? {}),
      timeoutSec: input.timeoutSec ?? DISCOVERY_TIMEOUT_SEC,
      graceSec: DISCOVERY_GRACE_SEC,
      stdin: buildAcpDiscoveryInput(cwd),
      onLog: async () => {},
    },
  );

  const outcome = parseCopilotAcpModels(result.stdout);
  if (outcome.models.length > 0) return outcome.models;
  if (result.timedOut) throw new Error("`copilot --acp` timed out.");
  const detail = outcome.errorMessage ?? (firstNonEmptyLine(result.stderr) || firstNonEmptyLine(result.stdout));
  throw new Error(detail ? `\`copilot --acp\` returned no models: ${detail}` : "`copilot --acp` returned no models.");
}

export interface ModelsCache {
  list(): Promise<AdapterModel[]>;
  refresh(): Promise<AdapterModel[]>;
}

export function createModelsCache(
  discover: () => Promise<AdapterModel[]>,
  fallback: readonly AdapterModel[],
): ModelsCache {
  let cache: { expiresAt: number; models: AdapterModel[] } | null = null;
  let inFlight: Promise<AdapterModel[]> | null = null;

  async function load(): Promise<AdapterModel[]> {
    try {
      const models = await discover();
      cache = { expiresAt: Date.now() + MODELS_CACHE_TTL_MS, models };
      return models;
    } catch (err) {
      const models = cache?.models ?? [...fallback];
      console.warn(
        `[copilot-local] Model discovery failed (${err instanceof Error ? err.message : String(err)}); serving the ${
          cache ? "last known" : "built-in"
        } catalog.`,
      );
      cache = { expiresAt: Date.now() + FAILURE_CACHE_TTL_MS, models };
      return models;
    }
  }

  function loadOnce(): Promise<AdapterModel[]> {
    inFlight ??= load().finally(() => {
      inFlight = null;
    });
    return inFlight;
  }

  async function list(): Promise<AdapterModel[]> {
    if (cache && cache.expiresAt > Date.now()) return cache.models;
    return loadOnce();
  }

  return { list, refresh: loadOnce };
}

const copilotModelsCache = createModelsCache(discoverCopilotModels, fallbackModels);
export const listCopilotModels = copilotModelsCache.list;
export const refreshCopilotModels = copilotModelsCache.refresh;
