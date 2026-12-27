import { and, asc, eq, inArray, or, sql } from "drizzle-orm";
import { companySkillRepositorySnapshots, companySkillVersions, companySkills, pluginCompanySettings, pluginManagedResources, plugins, type Db } from "@paperclipai/db";
import { readPaperclipSkillSyncPreference, resolvePaperclipDesiredSkillNames, writePaperclipSkillSyncPreference } from "@paperclipai/adapter-utils/server-utils";
import { unprocessable } from "../errors.js";
import { buildSkillRuntimeName } from "./company-skills.js";
import { ConfigurationIncompleteFailure } from "./configuration-incomplete.js";
import { currentSkillPackage, currentSkillVersion, runtimeSkillColumns, type InstalledRuntimeSkill } from "../modules/skills/index.js";
import { environmentService } from "./environments.js";
import { instanceSettingsService } from "./instance-settings.js";
import { pluginManagedSkillService } from "./plugin-managed-skills.js";
import { trackIdleWork } from "./task-admission.js";
import { logger } from "../middleware/logger.js";

export async function importAgentEnvironmentSkills(db: Db, agent: { companyId: string; defaultEnvironmentId: string | null }) {
  const environmentId = agent.defaultEnvironmentId ?? (await instanceSettingsService(db).get()).defaultEnvironmentId;
  const environment = environmentId ? await environmentService(db).getById(environmentId) : null;
  await environmentSkillConfig(db, agent.companyId, environment, {});
}

export async function importAgentEnvironmentSkillsBestEffort(
  db: Db,
  agent: { id: string; companyId: string; defaultEnvironmentId: string | null },
  context = "agent setup",
): Promise<void> {
  try {
    await importAgentEnvironmentSkills(db, agent);
  } catch (err) {
    logger.warn(
      { err, agentId: agent.id, companyId: agent.companyId },
      `Could not import environment skills during ${context}`,
    );
  }
}

export function importAgentEnvironmentSkillsInBackground(db: Db, agent: { id: string; companyId: string; defaultEnvironmentId: string | null }) {
  void trackIdleWork(importAgentEnvironmentSkillsBestEffort(db, agent, "agent setup"));
}

/** Environment capabilities join the normal authorized, versioned skill selection. */
export async function environmentSkillConfig(db: Db, companyId: string,
  environment: { driver: string; config: Record<string, unknown> | null } | null | undefined,
  config: Record<string, unknown>, installMissing = true, forRuntime = false): Promise<{ runtimeSkillPackagesVersion?: 1 | 2; environmentRows?: InstalledRuntimeSkill[]; config: Record<string, unknown>; skillKeys: string[]; shadowedSkills?: Array<{ key: string; shadowedBy: string }> }> {
  if (environment?.driver !== "plugin") return { config, skillKeys: [] };
  const { pluginKey, driverKey } = environment.config ?? {};
  if (typeof pluginKey !== "string" || typeof driverKey !== "string") return { config, skillKeys: [] };
  // Bind the driver's declared keys to their tenant-owned versions in one
  // snapshot. Only installation needs the full plugin manifest.
  const declaration = sql`(select driver
    from jsonb_array_elements(${plugins.manifestJson}->'environmentDrivers') driver
    where driver->>'driverKey' = ${driverKey} limit 1)`;
  const driverKeys = sql<string[] | null>`${declaration}->'skillKeys'`;
  const rows = await db.select({
    packages: sql<number | null>`case when ${declaration} @> '{"supportsTasks":true}'::jsonb
      then ${declaration}->'runtimeSkillPackagesVersion' end`,
    id: plugins.id, status: plugins.status, enabled: pluginCompanySettings.enabled,
    managed: sql<boolean>`(${plugins.manifestJson}->'capabilities') ? 'skills.managed'`,
    keys: driverKeys, resourceKey: pluginManagedResources.resourceKey, ...runtimeSkillColumns,
  }).from(plugins)
    .leftJoin(pluginCompanySettings, and(eq(pluginCompanySettings.companyId, companyId), eq(pluginCompanySettings.pluginId, plugins.id)))
    .leftJoin(pluginManagedResources, and(eq(pluginManagedResources.companyId, companyId), eq(pluginManagedResources.pluginId, plugins.id),
      eq(pluginManagedResources.resourceKind, "skill"), sql`${driverKeys} ? ${pluginManagedResources.resourceKey}`))
    .leftJoin(companySkills, and(eq(companySkills.companyId, companyId), eq(companySkills.id, pluginManagedResources.resourceId)))
    .leftJoin(companySkillVersions, currentSkillVersion)
    .leftJoin(companySkillRepositorySnapshots, currentSkillPackage)
    .where(eq(plugins.pluginKey, pluginKey))
    .orderBy(asc(companySkills.name), asc(companySkills.key));
  const plugin = rows[0];
  const keys = plugin?.keys ?? [];
  const delivery = forRuntime && plugin?.status === "ready" && plugin.enabled !== false
    && (plugin.packages === 1 || plugin.packages === 2)
    ? { runtimeSkillPackagesVersion: plugin.packages } as const : {};
  if (!plugin || !keys.length) return { config, skillKeys: [], ...delivery };
  if (plugin.status !== "ready" || plugin.enabled === false || !plugin.managed) {
    throw unprocessable("Environment skills require an enabled plugin with skills.managed capability");
  }
  const selected = new Map(rows.flatMap(row => row.resourceKey && row.skill ? [[row.resourceKey, row.skill.key] as const] : []));
  if (forRuntime && !installMissing && keys.some(key => !selected.has(key))) {
    throw new ConfigurationIncompleteFailure("A required environment skill is unavailable. Restore it before retrying this task.", {
      configurationIncomplete: { reason: "skill_unavailable", actionUrl: "/skills" },
    });
  }
  const missing = installMissing ? keys.filter(key => !selected.has(key)) : [];
  const [source] = missing.length ? await db.select({ manifestJson: plugins.manifestJson }).from(plugins)
    .where(and(eq(plugins.id, plugin.id), eq(plugins.status, "ready"))) : [];
  for (const key of missing) {
    const result = await pluginManagedSkillService(db, { pluginId: plugin.id, pluginKey, manifest: source?.manifestJson }).reconcile(key, companyId);
    if (!result.skill) throw unprocessable("Environment skill is unavailable");
    selected.set(key, result.skill.key);
  }
  const preference = readPaperclipSkillSyncPreference(config);
  const explicit = new Set(preference.desiredSkillEntries.map(entry => entry.key));
  const skillKeys = keys.flatMap(key => selected.has(key) ? [selected.get(key)!] : []);
  if (!explicit.size) {
    const environmentRows = forRuntime && !missing.length
      ? rows.flatMap(({ skill, version, receipt }) => skill && !skill.accessSourceId ? [{ skill, version, receipt }] : [])
      : undefined;
    return { ...delivery, config: writePaperclipSkillSyncPreference(config, skillKeys), skillKeys, ...(environmentRows ? { environmentRows } : {}) };
  }
  const candidates = await db.select({ key: companySkills.key, slug: companySkills.slug, name: companySkills.name })
    .from(companySkills).where(and(eq(companySkills.companyId, companyId),
      or(inArray(sql<string>`lower(${companySkills.key})`, [...new Set([...explicit, ...skillKeys])].map(key => key.toLowerCase())),
        inArray(sql<string>`lower(${companySkills.slug})`, [...explicit].map(key => key.toLowerCase().split("/").at(-1)!.replace(/--[a-f0-9]{10}$/, ""))))));
  const names = candidates.map(skill => ({ key: skill.key, runtimeName: buildSkillRuntimeName(skill.key, skill.slug) }));
  const entries = preference.desiredSkillEntries.map(entry => ({ ...entry,
    key: resolvePaperclipDesiredSkillNames(writePaperclipSkillSyncPreference({}, [entry]), names)[0] ?? entry.key,
  }));
  const selectedKeys = new Set(entries.map(entry => entry.key));
  const required = candidates.filter(skill => skillKeys.includes(skill.key));
  const shadowedSkills = candidates.flatMap(skill => {
    if (skillKeys.includes(skill.key) || !selectedKeys.has(skill.key)) return [];
    const winner = required.find(candidate => candidate.slug === skill.slug || candidate.name === skill.name);
    return winner ? [{ key: skill.key, shadowedBy: winner.key }] : [];
  });
  const shadowed = new Set(shadowedSkills.map(skill => skill.key));
  return { ...delivery, config: writePaperclipSkillSyncPreference(config, [
    ...entries.filter(entry => !shadowed.has(entry.key)),
    ...skillKeys.filter(key => !selectedKeys.has(key))]), skillKeys,
    ...(shadowedSkills.length ? { shadowedSkills } : {}),
  };
}
