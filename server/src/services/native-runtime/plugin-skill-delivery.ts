import type { Db } from "@paperclipai/db";
import {
  parseEnvironmentTaskResult,
  type PluginEnvironmentTaskAssets,
  type PluginEnvironmentTaskOperation,
} from "@paperclipai/plugin-sdk";
import { mapWithConcurrency } from "../../lib/map-with-concurrency.js";
import { parseNativeRuntimeContext, type NativeRuntimeAssetReference } from "../../vendor/paperclip-runner/index.js";
import { withSkillPackageReadScope } from "../skill-package-store.js";
import { prepareRuntimeContextSource } from "./runtime-context.js";
import { readLocalManifest } from "./runtime-skill-preservation.js";
import { stageMissingSkillPackages, type AuthorizedSkillPackage } from "./remote-skill-delivery.js";

type Prepare = Extract<PluginEnvironmentTaskOperation, { kind: "prepare" }>;

async function directory(bundle: NativeRuntimeAssetReference) {
  const { entries, expected } = await readLocalManifest(bundle);
  return { files: entries, rootPath: expected };
}

/** Called only after the host has bound the worker, lease, run and project scope.
 * Keep the same requirements (and digest) on both calls. Only delivery changes. */
export async function preparePluginAssets(
  db: Db,
  binding: { companyId: string; runId: string; agentId: string },
  taskId: string,
  operation: Prepare,
  { version, deadline, cancellation }: { version?: 1; deadline: number; cancellation?: AbortSignal },
  dispatch: (request: Prepare, remainingMs: number) => Promise<unknown>,
) {
  if (operation.requirements.identity.runId !== binding.runId) throw new Error("Plugin asset run mismatch");
  const context = parseNativeRuntimeContext(operation.requirements.runtimeContext);
  const remaining = () => {
    const ms = deadline - Date.now();
    if (ms <= 0) throw new Error("Task asset preparation timed out");
    return ms;
  };
  const expiry = AbortSignal.timeout(remaining());
  const signal = cancellation ? AbortSignal.any([cancellation, expiry]) : expiry;
  async function send(request: Prepare) {
    signal.throwIfAborted();
    return parseEnvironmentTaskResult(request, taskId, await dispatch(request, remaining()));
  }

  // The read scope holds a lease on each temporary archive through the final
  // worker reply, without holding a storage I/O slot while the worker runs.
  return withSkillPackageReadScope(db, async () => {
    // A rollback between selection and dispatch leaves the pinned paths empty.
    // Use the same authorized installer as a directory-only Runner before RPC.
    const packages = version === 1 ? new Map<number, AuthorizedSkillPackage>() : undefined;
    const source = await prepareRuntimeContextSource(db, binding, context, { deferUntilStaged: false, remoteLaunch: true });
    const staged = await source.forStaging(packages);
    if (!packages) {
      if (staged.instructions.bundle.rootPath !== context.instructions.bundle.rootPath ||
          staged.skills.some((skill, index) => skill.bundle.rootPath !== context.skills[index]!.bundle.rootPath)) {
        throw new Error("Pinned plugin asset root changed");
      }
      return send(operation);
    }
    const instructions = await directory(staged.instructions.bundle);
    const skills = await mapWithConcurrency(staged.skills, 8, async ({ bundle }, index) => {
      const item = packages.get(index);
      if (!item) return directory(bundle);
      if (!item.files) throw new Error("Missing authorized skill manifest");
      return { files: await item.files(), package: item.reference };
    });
    const assets: PluginEnvironmentTaskAssets = { version: 1, instructions, skills };
    const result = await send({ ...operation, assets });
    if (result.kind !== "missing_skill_packages") return result;

    const archives: NonNullable<PluginEnvironmentTaskAssets["archives"]> = [];
    await stageMissingSkillPackages(packages, result.missing,
      async jobs => { await mapWithConcurrency(jobs, 8, job => job()); },
      async (archiveSha256, path) => { archives.push({ archiveSha256, path }); }, signal);
    // The shared transport recovers unavailable archives from the pinned version.
    // Its recovery callback replaces the source bundle and drops the offer.
    for (const index of result.missing) {
      if (!packages.has(index)) skills[index] = await directory(staged.skills[index]!.bundle);
    }
    return send({ ...operation, assets: { ...assets, archives } });
  }, signal);
}
