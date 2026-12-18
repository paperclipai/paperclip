import { unprocessable } from "../errors.js";
import { measureRunPhase } from "./execution-preparation-timing.js";
import { promises as fs } from "node:fs";
import path from "node:path";
import type { Db } from "@paperclipai/db";
import type { CompanySkillVersionFileInventoryEntry } from "@paperclipai/shared";
import { skillPackageStore, skillVersionUsesWholePackage, type StoredSkillVersion } from "./skill-package-store.js";
import { extractSkillPackageArchive, assertSkillPackageFileSize, packageSha256, skillPackageManifest, verifySkillPackageDirectory, relocateSkillPackageVerification, type SkillPackageFile, type SkillPackageManifest } from "./skill-package-files.js";
import { REPOSITORY_CONTENT_DIR, repositorySkillProjection } from "./skill-repository-package.js";
import { assertSkillSnapshotPath, skillFileBytes } from "./skill-snapshot.js";
import { ensureSkillCacheDirectory, publishSkillDirectoryAtomically } from "./skill-version-cache.js";

type ProjectedFile = SkillPackageFile & { sourcePath?: string; generated?: Buffer };
// Only the wrapper/policy bytes and file metadata are retained, never a decoded repository.
const projections = new Map<string, { files: ProjectedFile[]; bytes: number }>();
let projectionBytes = 0;
const MAX_PROJECTION_BYTES = 16 * 1024 * 1024;
const MAX_PROJECTIONS = 256;
const repositoryFiles = new WeakMap<SkillPackageManifest, ProjectedFile[]>();
function originalFiles(version: StoredSkillVersion, manifest: SkillPackageManifest): ProjectedFile[] {
  if (version.repositorySnapshotId) {
    let shared = repositoryFiles.get(manifest);
    if (!shared) {
      shared = manifest.files.map(file => ({ ...file, sourcePath: file.path, path: `${REPOSITORY_CONTENT_DIR}/${file.path}` }));
      repositoryFiles.set(manifest, shared);
    }
    return [...shared];
  }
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
  function readOriginalFile(version: StoredSkillVersion, sourcePath: string, maxBytes?: number, projected?: ProjectedFile) {
    return store.readVersionFile({ ...version, packageSnapshotId: version.repositorySnapshotId ?? version.packageSnapshotId,
      packageFileMap: projected ? [{ path: sourcePath, sourcePath, kind: projected.kind, encoding: projected.encoding }] : null }, sourcePath, true, maxBytes);
  }
  async function inventory(version: StoredSkillVersion) {
    const id = version.repositorySnapshotId ?? version.packageSnapshotId;
    if (!id) throw new Error("Skill version has no package");
    const manifest = await store.manifest(version.companyId, id);
    const files = originalFiles(version, manifest).map(({ path, kind }) => ({ path, kind }));
    if (version.repositorySnapshotId) {
      files.unshift({ path: "SKILL.md", kind: "skill" });
      const policy = path.posix.join(path.posix.dirname(version.repositorySkillPath!), "agents/openai.yaml");
      const file = manifest.files.find(file => file.path === policy);
      if (file) files.push({ path: "agents/openai.yaml", kind: file.kind });
    }
    return files;
  }
  async function projection(version: StoredSkillVersion, maxBytes?: number, manifestInput?: SkillPackageManifest): Promise<ProjectedFile[]> {
    const id = version.repositorySnapshotId ?? version.packageSnapshotId;
    if (!id) throw new Error("Skill version has no package");
    const manifest = manifestInput ?? await store.manifest(version.companyId, id);
    const key = `${version.companyId}:${version.id}:${manifest.contentHash}`;
    const files = originalFiles(version, manifest);
    const cached = projections.get(key);
    if (cached) return [...files, ...cached.files];
    const generatedFiles: ProjectedFile[] = [];
    if (version.repositorySnapshotId) {
      if (!version.repositorySkillPath) throw new Error("Repository skill entrypoint is missing");
      const wanted = new Set([version.repositorySkillPath, path.posix.join(path.posix.dirname(version.repositorySkillPath), "agents/openai.yaml")]);
      for (const file of manifest.files.filter(file => wanted.has(file.path))) assertSkillPackageFileSize(file.size, maxBytes);
      const selected: CompanySkillVersionFileInventoryEntry[] = [];
      for (const file of manifest.files.filter(file => wanted.has(file.path))) {
        const original = await readOriginalFile(version, file.path, maxBytes);
        if (!original) throw new Error("Repository skill file is missing");
        selected.push(original);
      }
      const generated = repositorySkillProjection(selected, version.repositorySkillPath!).filter(file => !file.path.startsWith(`${REPOSITORY_CONTENT_DIR}/`));
      for (const file of generated) {
        const bytes = skillFileBytes(file);
        generatedFiles.push({ path: file.path, kind: file.kind, encoding: file.encoding ?? "utf8", executable: Boolean(file.executable),
          size: bytes.length, sha256: packageSha256(bytes), generated: bytes });
      }
    }
    // Retain only tiny generated wrappers/policies per version. Shared package
    // file metadata follows the bounded manifest cache through the WeakMap.
    const bytes = generatedFiles.reduce((sum, file) => sum + (file.generated?.length ?? 0) + 512, 0);
    while (projections.size && (projections.size >= MAX_PROJECTIONS || projectionBytes + bytes > MAX_PROJECTION_BYTES)) {
      const first = projections.keys().next().value!;
      projectionBytes -= projections.get(first)!.bytes;
      projections.delete(first);
    }
    if (generatedFiles.length && bytes <= MAX_PROJECTION_BYTES) { projections.set(key, { files: generatedFiles, bytes }); projectionBytes += bytes; }
    return [...files, ...generatedFiles];
  }
  // Resolve the committed file list before opening the package. Only a publisher
  // that actually needs to fill a staging directory pays for the file bodies.
  async function prepare(version: StoredSkillVersion, markdown?: string) {
    const packageId = version.repositorySnapshotId ?? version.packageSnapshotId;
    let direct: { manifest: SkillPackageManifest; archive: Buffer } | undefined;
    const files = await measureRunPhase("skills.repository.read", async (): Promise<ProjectedFile[]> => {
      if (packageId) {
        // The catalog already carries SKILL.md. It can supply the entire
        // package only if its bytes and mode reproduce the immutable receipt.
        if (markdown !== undefined && !version.repositorySnapshotId) {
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
        return projection(version, undefined, direct?.manifest);
      }
      const inline = await store.versionFiles(version);
      if (!inline.some(file => file.path === "SKILL.md")) throw unprocessable("Skill version has no SKILL.md snapshot.");
      return skillPackageManifest(inline).files.map((file, i) => ({ ...file, generated: skillFileBytes(inline[i]!) }));
    });
    async function populate(staging: string) {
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
          if (file.generated) await fs.writeFile(target, file.generated, { mode });
          else await fs.copyFile(path.join(root!, file.sourcePath!), target);
          await fs.chmod(target, mode);
        });
      }
      if (!packageId || files.every(file => file.generated)) return write();
      if (direct) return extractSkillPackageArchive(direct.archive, staging, direct.manifest);
      return store.withPackage(version.companyId, packageId, write);
    }
    return { files, populate };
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
    const id = (version.repositorySnapshotId ?? version.packageSnapshotId)!;
    const manifest = await store.manifest(version.companyId, id);
    const file = originalFiles(version, manifest).find(file => file.path === relative)
      ?? (await projection(version, maxBytes)).find(file => file.path === relative);
    if (!file) return null;
    assertSkillPackageFileSize(file.size, maxBytes);
    const content = file.generated ? file.generated.toString(file.encoding)
      : (await readOriginalFile(version, file.sourcePath!, maxBytes, file))?.content;
    if (content === undefined) return null;
    return { path: file.path, kind: file.kind, content, encoding: file.encoding, executable: file.executable };
  }
  return { inventory, prepare, materialize, readFile };
}
