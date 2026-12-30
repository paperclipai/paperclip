import type { Db } from "@paperclipai/db";
import { readInstalledSkills } from "../../modules/skills/index.js";
import type { NativeRuntimeContextSnapshot } from "../../vendor/paperclip-runner/index.js";
import { skillAccessService } from "../skill-access.js";
import { skillPackageRuntime } from "../skill-package-runtime.js";
import { skillPackageStore, type StoredSkillVersion } from "../skill-package-store.js";
import { runtimeAssetManifest } from "../skill-runtime-receipt.js";
import { prepareRuntimeContextSource } from "./runtime-context.js";
import { authorizedSkillPackage, type AuthorizedSkillPackage } from "./remote-skill-delivery.js";

export interface PrefetchedPluginAssetRun {
  responsibleUserId: string | null;
  contextSnapshot: Record<string, unknown> | null;
}

/**
 * Verifies current-run skill access for a cached warm plugin asset offer in a
 * single `readInstalledSkills` query using the run columns already returned by
 * `WARM_ATTACHMENT_PREPARE_FAST_SQL`. Returns `null` when any skill lacks a
 * versioned runtime receipt so the caller falls back to full `forStaging`.
 */
export async function verifyCachedOfferSkillAccessFast(
  db: Db,
  binding: { companyId: string; runId: string; agentId: string },
  context: NativeRuntimeContextSnapshot,
  prefetchedRun: PrefetchedPluginAssetRun,
  packages: Map<number, AuthorizedSkillPackage>,
): Promise<NativeRuntimeContextSnapshot | null> {
  if (context.skills.length === 0) return context;
  if (context.skills.some((skill) => !skill.versionId)) return null;
  const pins = prefetchedRun.contextSnapshot?.skillVersions;
  if (
    pins !== undefined &&
    (!pins ||
      typeof pins !== "object" ||
      Array.isArray(pins) ||
      context.skills.some((skill) => (pins as Record<string, unknown>)[skill.key] !== skill.versionId))
  ) {
    throw new Error("Skill recovery differs from the admitted version selection");
  }
  const actor = {
    type: "agent" as const,
    companyId: binding.companyId,
    agentId: binding.agentId,
    runId: binding.runId,
    source: "agent_jwt" as const,
    onBehalfOfUserId:
      prefetchedRun.responsibleUserId === "local-board" ? null : prefetchedRun.responsibleUserId,
  };
  const ids = context.skills.map((skill) => skill.versionId!);
  const rows = await readInstalledSkills(db, skillAccessService(db, actor), binding.companyId, {
    keys: new Set(),
    versionIds: ids,
  });
  const store = skillPackageStore(db);
  const versions = new Map<string, StoredSkillVersion>();
  for (const { version, receipt } of rows) {
    if (!version) continue;
    versions.set(version.id, version);
    store.remember(version, receipt);
  }
  if (ids.some((id) => !versions.has(id))) {
    throw new Error("Pinned skill version is unavailable for recovery");
  }
  const skills: NativeRuntimeContextSnapshot["skills"] = [];
  for (let index = 0; index < context.skills.length; index += 1) {
    const skill = context.skills[index]!;
    const version = versions.get(skill.versionId!)!;
    if (!version.runtimeReceipt) return null;
    const authorized = await authorizedSkillPackage(db, version, index, skill.bundle);
    if (
      !authorized ||
      version.runtimeReceipt.digest !== skill.bundle.digest ||
      version.runtimeReceipt.manifestDigest !== skill.bundle.manifestDigest ||
      version.runtimeReceipt.fileCount !== skill.bundle.fileCount ||
      version.runtimeReceipt.totalBytes !== skill.bundle.totalBytes
    ) {
      return null;
    }
    const selected = { ...skill };
    packages.set(index, {
      ...authorized,
      files: async () =>
        runtimeAssetManifest(await skillPackageRuntime(db).prepare(version), skill.bundle).manifestFiles,
      recover: async () => {
        packages.clear();
        const fallback = await prepareRuntimeContextSource(db, binding, context, {
          deferUntilStaged: false,
          remoteLaunch: true,
        });
        const recovered = await fallback.forStaging(packages);
        selected.bundle = recovered.skills[index]!.bundle;
      },
    });
    skills.push(selected);
  }
  return { ...context, skills };
}
