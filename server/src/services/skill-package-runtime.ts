import { unprocessable } from "../errors.js";
import { measureRunPhase } from "./execution-preparation-timing.js";
import { constants as fsConstants, promises as fs } from "node:fs";
import path from "node:path";
import type { Db } from "@paperclipai/db";
import { skillPackageStore, skillVersionUsesWholePackage, type StoredSkillVersion } from "./skill-package-store.js";
import { extractSkillPackageArchive, assertSkillPackageFileSize, packageSha256, skillPackageManifest, verifySkillPackageDirectory, relocateSkillPackageVerification, type SkillPackageFile, type SkillPackageManifest } from "./skill-package-files.js";
import { REPOSITORY_CONTENT_DIR, repositoryPolicyPath, repositorySkillWrapper } from "./skill-repository-package.js";
import { assertSkillSnapshotPath, skillFileBytes } from "./skill-snapshot.js";
import { recordFileManifestVerification } from "./file-manifest-cache.js";
import { ensureSkillCacheDirectory, publishSkillDirectoryAtomically } from "./skill-version-cache.js";

type ProjectedFile = SkillPackageFile & { sourcePath?: string; generated?: Buffer };
// The v1 runtime digest covers both the shared tree and the entrypoint files.
// Policy bytes already exist in the archive. Only their destination changes.
export function repositoryRuntimeFiles(manifest: SkillPackageManifest, skillPath: string, wrapper: string): ProjectedFile[] {
  const policyPath = repositoryPolicyPath(skillPath);
  const files: ProjectedFile[] = manifest.files.map(file => ({
    ...file, sourcePath: file.path, path: `${REPOSITORY_CONTENT_DIR}/${file.path}`,
  }));
  const generated = Buffer.from(wrapper);
  files.push({ path: "SKILL.md", kind: "skill", encoding: "utf8", executable: false,
    size: generated.length, sha256: packageSha256(generated), generated });
  const policy = manifest.files.find(file => file.path === policyPath);
  if (policy) files.push({ ...policy, sourcePath: policyPath, path: "agents/openai.yaml" });
  return files;
}

function mappedFiles(version: StoredSkillVersion, manifest: SkillPackageManifest): ProjectedFile[] {
  if (!version.packageFileMap) return manifest.files.map(file => ({ ...file, sourcePath: file.path }));
  const byPath = new Map(manifest.files.map(file => [file.path, file]));
  return version.packageFileMap.map(mapping => {
    assertSkillSnapshotPath(mapping.path);
    assertSkillSnapshotPath(mapping.sourcePath);
    const file = byPath.get(mapping.sourcePath);
    if (!file) throw new Error("Skill version references a missing package file");
    return { ...file, ...mapping, encoding: mapping.encoding ?? file.encoding };
  });
}
const POPULATE_CONCURRENCY = 24;

async function runBoundedPool<T>(
  items: readonly T[],
  concurrency: number,
  work: (item: T) => Promise<void>,
): Promise<void> {
  if (items.length === 0) return;
  let nextIndex = 0;
  let hasError = false;
  let firstError: unknown;
  const workerCount = Math.min(concurrency, items.length);
  await Promise.all(Array.from({ length: workerCount }, async () => {
    while (!hasError) {
      const index = nextIndex++;
      if (index >= items.length) return;
      try {
        await work(items[index]!);
      } catch (error) {
        if (!hasError) {
          hasError = true;
          firstError = error;
        }
        return;
      }
    }
  }));
  if (hasError) throw firstError;
}

export function skillPackageRuntime(db: Db) {
  const store = skillPackageStore(db);
  async function inventory(version: StoredSkillVersion) {
    const id = version.repositorySnapshotId ?? version.packageSnapshotId;
    if (!id) throw new Error("Skill version has no package");
    const manifest = await store.manifest(version.companyId, id);
    if (!version.repositorySnapshotId) return mappedFiles(version, manifest).map(({ path, kind }) => ({ path, kind }));
    if (!version.repositorySkillPath) throw new Error("Repository skill entrypoint is missing");
    const files = manifest.files.map(file => ({ path: `${REPOSITORY_CONTENT_DIR}/${file.path}`, kind: file.kind }));
    files.unshift({ path: "SKILL.md", kind: "skill" });
    const policyPath = repositoryPolicyPath(version.repositorySkillPath);
    const policy = manifest.files.find(file => file.path === policyPath);
    if (policy) files.push({ path: "agents/openai.yaml", kind: policy.kind });
    return files;
  }

  async function wrapper(version: StoredSkillVersion, maxBytes?: number) {
    if (version.repositoryWrapper != null) return version.repositoryWrapper;
    // Compatibility with older publishers until background conversion completes.
    const entry = version.repositorySkillPath!;
    const original = await store.readVersionFile({ ...version, packageSnapshotId: version.repositorySnapshotId,
      packageFileMap: null }, entry, true, maxBytes);
    return repositorySkillWrapper(entry, original);
  }

  // Resolve the committed file list before opening the package. Only a publisher
  // that actually needs to fill a staging directory pays for the file bodies.
  async function prepare(version: StoredSkillVersion, markdown?: string) {
    const packageId = version.repositorySnapshotId ?? version.packageSnapshotId;
    let direct: { manifest: SkillPackageManifest; archive: Buffer } | undefined;
    const projected = await measureRunPhase("skills.repository.read", async (): Promise<ProjectedFile[]> => {
      if (packageId) {
        if (version.repositorySnapshotId) {
          if (!version.repositorySkillPath) throw new Error("Repository skill entrypoint is missing");
          if (version.repositoryWrapper != null) {
            direct = await store.publication(version, await store.descriptor(version.companyId, packageId)) ?? undefined;
          }
          const manifest = direct?.manifest ?? await store.manifest(version.companyId, packageId);
          return repositoryRuntimeFiles(manifest, version.repositorySkillPath, await wrapper(version));
        }
        // Catalog Markdown can replace the entire package only when its
        // bytes, paths and mode reproduce the immutable receipt.
        if (markdown !== undefined) {
          const receipt = await store.descriptor(version.companyId, packageId);
          if (receipt.storage?.fileCount === 1 && receipt.storage.totalBytes === Buffer.byteLength(markdown)) {
            const candidate = skillPackageManifest([{ path: "SKILL.md", kind: "skill", content: markdown }]);
            if (candidate.contentHash === receipt.contentHash && skillVersionUsesWholePackage(version, candidate)) {
              return [{ ...candidate.files[0]!, generated: Buffer.from(markdown) }];
            }
          }
          const candidate = await store.publication(version, receipt);
          if (candidate && skillVersionUsesWholePackage(version, candidate.manifest)) direct = candidate;
        }
        return mappedFiles(version, direct?.manifest ?? await store.manifest(version.companyId, packageId));
      }
      const inline = await store.versionFiles(version);
      if (!inline.some(file => file.path === "SKILL.md")) throw unprocessable("Skill version has no SKILL.md snapshot.");
      return skillPackageManifest(inline).files.map((file, i) => ({ ...file, generated: skillFileBytes(inline[i]!) }));
    });
    async function populate(staging: string) {
      // Extract shared repository bytes straight into their final subtree.
      // Only the wrapper and optional policy remain to be placed beside it.
      const repository = direct && version.repositorySnapshotId ? path.join(staging, REPOSITORY_CONTENT_DIR) : null;
      if (direct && repository) {
        await fs.mkdir(repository, { mode: 0o700 });
        await extractSkillPackageArchive(direct.archive, repository, direct.manifest);
      }
      const files = direct && repository ? projected.slice(direct.manifest.files.length) : projected;
      async function write(root?: string) {
        const parentDirs = new Set<string>();
        for (const file of files) {
          const dir = path.dirname(path.join(staging, file.path));
          if (dir !== staging) parentDirs.add(dir);
        }
        await runBoundedPool([...parentDirs], POPULATE_CONCURRENCY, async dir => {
          await fs.mkdir(dir, { recursive: true });
        });
        await runBoundedPool(files, POPULATE_CONCURRENCY, async file => {
          const target = path.join(staging, file.path);
          const mode = file.executable ? 0o555 : 0o444;
          if (file.generated) {
            const handle = await fs.open(target, fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_WRONLY | fsConstants.O_NOFOLLOW, mode);
            let stat;
            try {
              await handle.chmod(mode);
              if (file.generated.byteLength > 0) await handle.writeFile(file.generated);
              stat = await handle.stat({ bigint: true });
            } finally {
              await handle.close();
            }
            if (file.generated.byteLength === file.size && packageSha256(file.generated) === file.sha256) {
              recordFileManifestVerification(target, stat, file.sha256);
            }
          } else {
            await fs.copyFile(path.join(root!, file.sourcePath!), target);
            await fs.chmod(target, mode);
          }
        });
      }
      if (repository) return write(repository);
      if (!packageId || files.every(file => file.generated)) return write();
      if (direct) return extractSkillPackageArchive(direct.archive, staging, direct.manifest);
      return store.withPackage(version.companyId, packageId, write);
    }
    return { files: projected, populate };
  }

  async function materialize(version: StoredSkillVersion, directory: string) {
    const { files, populate } = await prepare(version);
    const parent = path.dirname(directory);
    await ensureSkillCacheDirectory(parent, true);
    if (await measureRunPhase("skills.version.verify", () => verifySkillPackageDirectory(directory, files), { fileCount: files.length })) return directory;
    const staging = await fs.mkdtemp(path.join(parent, `.${version.id}-`));
    try {
      await populate(staging);
      if (!await verifySkillPackageDirectory(staging, files)) throw new Error("Prepared skill version failed integrity verification");
      if (await publishSkillDirectoryAtomically(db, staging, directory, () => verifySkillPackageDirectory(directory, files))) {
        relocateSkillPackageVerification(staging, directory, files);
      }
      return directory;
    } finally { await fs.rm(staging, { recursive: true, force: true }); }
  }
  async function readFile(version: StoredSkillVersion, relative: string, maxBytes?: number) {
    if (!version.repositorySnapshotId) return store.readVersionFile(version, relative, true, maxBytes);
    if (!version.repositorySkillPath) throw new Error("Repository skill entrypoint is missing");
    if (relative === "SKILL.md") {
      const content = await wrapper(version, maxBytes);
      assertSkillPackageFileSize(Buffer.byteLength(content), maxBytes);
      return { path: relative, kind: "skill" as const, content, encoding: "utf8" as const, executable: false };
    }
    const sourcePath = relative === "agents/openai.yaml" ? repositoryPolicyPath(version.repositorySkillPath)
      : relative.startsWith(`${REPOSITORY_CONTENT_DIR}/`) ? relative.slice(REPOSITORY_CONTENT_DIR.length + 1) : null;
    if (!sourcePath) return null;
    const file = await store.readVersionFile({ ...version, packageSnapshotId: version.repositorySnapshotId,
      packageFileMap: null }, sourcePath, true, maxBytes);
    return file ? { ...file, path: relative } : null;
  }
  return { inventory, prepare, materialize, readFile };
}
