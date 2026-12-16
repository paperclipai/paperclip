import fs from "node:fs/promises";
import path from "node:path";
import { resolveHomeAwarePath, resolvePaperclipInstanceRoot } from "../home-paths.js";
import {
  type AgentLike,
  ENTRY_KEY,
  FILE_KEY,
  MODE_KEY,
  ROOT_KEY,
  agentInstructionsBundleMode,
  asString,
  deriveBundleState,
  resolveManagedInstructionsRoot,
} from "./agent-instructions.js";
import { hostCommandsRestricted } from "./managed-sandbox-host-floor.js";

export async function permittedInstructionsConfig(
  agent: AgentLike,
  config: Record<string, unknown>,
): Promise<{ config: Record<string, unknown>; omitted: boolean; blocked: boolean }> {
  const configured = [config[FILE_KEY], config[ROOT_KEY]].map(asString).filter((value): value is string => Boolean(value));
  if (configured.length === 0 || !(await hostCommandsRestricted())) return { config, omitted: false, blocked: false };
  const root = resolveManagedInstructionsRoot(agent);
  const realRoot = await fs.realpath(root).catch(() => root);
  const inside = (base: string, candidate: string) => {
    const relative = path.relative(base, candidate);
    return relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
  };
  const within = async (base: string, realBase: string, candidate: string) => {
    if (!path.isAbsolute(candidate) || !inside(base, path.resolve(candidate))) return false;
    const real = await fs.realpath(candidate).catch(() => null);
    return real === null || inside(realBase, real);
  };
  const managed = (candidate: string) => within(root, realRoot, candidate);
  if ((await Promise.all(configured.map(managed))).every(Boolean)) return { config, omitted: false, blocked: false };
  const next = { ...config };
  const state = deriveBundleState({ ...agent, adapterConfig: config });
  const entry = path.resolve(root, state.entryFile);
  if (agentInstructionsBundleMode({ ...agent, adapterConfig: config }) === "managed" && await managed(entry)) {
    return { config: { ...next, [ROOT_KEY]: root, [FILE_KEY]: entry }, omitted: false, blocked: false };
  }
  const companyRoot = path.resolve(resolvePaperclipInstanceRoot(), "companies", agent.companyId);
  const realCompanyRoot = await fs.realpath(companyRoot).catch(() => companyRoot);
  if ((await Promise.all(configured.map((candidate) => within(companyRoot, realCompanyRoot, candidate)))).every(Boolean)) {
    return { config, omitted: false, blocked: false };
  }
  for (const key of [MODE_KEY, ROOT_KEY, ENTRY_KEY, FILE_KEY]) delete next[key];
  if (await externalInstructionsHaveContent(agent, config)) return { config: next, omitted: false, blocked: true };
  return { config: next, omitted: true, blocked: false };
}

async function externalInstructionsHaveContent(agent: AgentLike, config: Record<string, unknown>): Promise<boolean> {
  const state = deriveBundleState({ ...agent, adapterConfig: config });
  const candidates = [
    state.resolvedEntryPath,
    asString(config[FILE_KEY]) ? resolveHomeAwarePath(asString(config[FILE_KEY])!) : null,
    state.rootPath && state.entryFile ? path.resolve(resolveHomeAwarePath(state.rootPath), state.entryFile) : null,
  ].filter((value): value is string => Boolean(value) && path.isAbsolute(value!));
  for (const candidate of candidates) {
    const stat = await fs.stat(candidate).catch(() => null);
    if (stat?.isFile() && stat.size > 0) return true;
  }
  return false;
}
