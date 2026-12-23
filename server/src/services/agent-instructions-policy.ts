import fs from "node:fs/promises";
import path from "node:path";
import { resolveHomeAwarePath } from "../home-paths.js";
import {
  type AgentLike,
  ENTRY_KEY,
  FILE_KEY,
  MODE_KEY,
  ROOT_KEY,
  agentInstructionsBundleMode,
  deriveBundleState,
  instructionLocationPaths,
  permittedInstructionsRoot,
  resolveManagedInstructionsRoot,
} from "./agent-instructions.js";
import { hostCommandsRestricted } from "./managed-sandbox-host-floor.js";

export async function permittedInstructionsConfig(
  agent: AgentLike,
  config: Record<string, unknown>,
  adapterType?: string | null,
): Promise<{ config: Record<string, unknown>; omitted: boolean; blocked: boolean }> {
  if (!(await hostCommandsRestricted())) return { config, omitted: false, blocked: false };
  const locations = instructionLocationPaths(config, adapterType ? [adapterType] : []);
  if (locations.length === 0) return { config, omitted: false, blocked: false };
  const permitted = async (absolute: string | null) => absolute !== null && (await permittedInstructionsRoot(agent, absolute));
  if ((await Promise.all(locations.map((location) => permitted(location.absolute)))).every(Boolean)) {
    const rewritten = locations.filter((location) => config[location.key] !== location.absolute);
    if (rewritten.length === 0) return { config, omitted: false, blocked: false };
    return { config: { ...config, ...Object.fromEntries(rewritten.map((location) => [location.key, location.absolute])) }, omitted: false, blocked: false };
  }
  const locationKeys = new Set(locations.map((location) => location.key));
  const root = resolveManagedInstructionsRoot(agent);
  const checked = { ...config, ...Object.fromEntries(locations.map((location) => [location.key, location.absolute])) };
  const state = deriveBundleState({ ...agent, adapterConfig: checked });
  const entry = path.resolve(root, state.entryFile);
  if (agentInstructionsBundleMode({ ...agent, adapterConfig: checked }) === "managed" && await permitted(entry)) {
    const managed = { ...config };
    for (const key of locationKeys) delete managed[key];
    managed[ROOT_KEY] = root;
    managed[FILE_KEY] = entry;
    return { config: managed, omitted: false, blocked: false };
  }
  const next = { ...config };
  for (const key of new Set([MODE_KEY, ROOT_KEY, ENTRY_KEY, FILE_KEY, ...locationKeys])) delete next[key];
  if (await externalInstructionsHaveContent(agent, checked, adapterType)) return { config: next, omitted: false, blocked: true };
  return { config: next, omitted: true, blocked: false };
}

async function externalInstructionsHaveContent(agent: AgentLike, config: Record<string, unknown>, adapterType?: string | null): Promise<boolean> {
  const state = deriveBundleState({ ...agent, adapterConfig: config });
  const candidates = [
    state.resolvedEntryPath,
    state.rootPath && state.entryFile ? path.resolve(resolveHomeAwarePath(state.rootPath), state.entryFile) : null,
    ...instructionLocationPaths(config, adapterType ? [adapterType] : []).filter((location) => !location.isRoot).map((location) => location.absolute),
  ].filter((value): value is string => Boolean(value) && path.isAbsolute(value!));
  for (const candidate of candidates) {
    const stat = await fs.stat(candidate).catch(() => null);
    if (stat?.isFile() && stat.size > 0) return true;
  }
  return false;
}
