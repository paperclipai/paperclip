import { and, eq, sql } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import {
  pluginManagedResources,
  plugins,
  companySkills,
} from "@paperclipai/db";
import { joinFrontmatterBlock, normalizeAgentUrlKey, splitFrontmatterBlock } from "@paperclipai/shared";
import type {
  CompanySkill,
  PaperclipPluginManifestV1,
  PluginManagedSkillDeclaration,
  PluginManagedSkillResolution,
} from "@paperclipai/shared";
import { conflict, notFound } from "../errors.js";
import { logActivity } from "./activity-log.js";
import { companySkillService } from "./company-skills.js";

const MANAGED_SKILL_RESOURCE_KIND = "skill";

interface PluginManagedSkillServiceOptions {
  pluginId: string;
  pluginKey: string;
  manifest?: PaperclipPluginManifestV1 | null;
}

function pluginKeySlug(pluginKey: string) {
  return normalizeAgentUrlKey(pluginKey) ?? "plugin";
}

function canonicalSkillKey(pluginKey: string, skillKey: string) {
  return `plugin/${pluginKeySlug(pluginKey)}/${skillKey}`;
}

function managedSkillName(pluginKey: string, declaration: PluginManagedSkillDeclaration) {
  const shortPlugin = pluginKeySlug(pluginKey.split(".").at(-1)!).replace(/^plugin-/, "");
  return `plugin-${shortPlugin}-${normalizeAgentUrlKey(declaration.slug ?? declaration.skillKey) ?? declaration.skillKey}`;
}

function yamlString(value: string) {
  return JSON.stringify(value);
}

function buildDefaultMarkdown(
  pluginKey: string,
  declaration: PluginManagedSkillDeclaration,
) {
  const description = declaration.description?.trim() || `${declaration.displayName} plugin skill.`;
  return [
    "---",
    `name: ${yamlString(managedSkillName(pluginKey, declaration))}`,
    `slug: ${yamlString(managedSkillName(pluginKey, declaration))}`,
    `description: ${yamlString(description)}`,
    `key: ${yamlString(canonicalSkillKey(pluginKey, declaration.skillKey))}`,
    "---",
    "",
    `# ${declaration.displayName}`,
    "",
    description,
    "",
  ].join("\n");
}

function withManagedSkillKey(markdown: string, canonicalKey: string, name: string) {
  const block = splitFrontmatterBlock(markdown.replace(/\r\n/g, "\n"));
  const fields: Record<string, string> = { key: canonicalKey, name, slug: name };
  const seen = new Set<string>();
  let continuation = false;
  const lines = block.frontmatterText.split("\n").flatMap(line => {
    const field = /^(key|name|slug|"(?:key|name|slug)"|'(?:key|name|slug)')\s*:/.exec(line);
    if (field) {
      const key = field[1].replace(/["']/g, "");
      seen.add(key); continuation = true;
      return [`${key}: ${yamlString(fields[key])}`];
    }
    if (continuation && /^(?:\s|$)/.test(line)) return [];
    continuation = false;
    return [line];
  });
  for (const [key, value] of Object.entries(fields)) if (!seen.has(key)) lines.push(`${key}: ${yamlString(value)}`);
  return joinFrontmatterBlock({ ...block, hasFrontmatter: true, frontmatterText: lines.join("\n") });
}

function buildPackageFiles(
  pluginKey: string,
  declaration: PluginManagedSkillDeclaration,
) {
  const root = declaration.skillKey;
  const canonicalKey = canonicalSkillKey(pluginKey, declaration.skillKey);
  const files: Record<string, string> = {
    [`${root}/SKILL.md`]: declaration.markdown?.trim()
      ? withManagedSkillKey(declaration.markdown, canonicalKey, managedSkillName(pluginKey, declaration))
      : buildDefaultMarkdown(pluginKey, declaration),
  };
  for (const file of declaration.files ?? []) {
    files[`${root}/${file.path}`] = file.content;
  }
  return files;
}

function buildDeclaredSkillFiles(
  pluginKey: string,
  declaration: PluginManagedSkillDeclaration,
) {
  const packageFiles = buildPackageFiles(pluginKey, declaration);
  const root = declaration.skillKey;
  const prefix = `${root}/`;
  const files: Record<string, string> = {};
  for (const [filePath, content] of Object.entries(packageFiles)) {
    files[filePath.startsWith(prefix) ? filePath.slice(prefix.length) : filePath] = content;
  }
  return files;
}

function buildSkillDefaults(
  pluginKey: string,
  declaration: PluginManagedSkillDeclaration,
) {
  return {
    skillKey: declaration.skillKey,
    displayName: declaration.displayName,
    slug: managedSkillName(pluginKey, declaration),
    description: declaration.description ?? null,
    canonicalKey: canonicalSkillKey(pluginKey, declaration.skillKey),
    files: [
      "SKILL.md",
      ...(declaration.files ?? []).map((file) => file.path),
    ],
  };
}

function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.entries(value as Record<string, unknown>)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, entry]) => `${JSON.stringify(key)}:${stableJson(entry)}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}

function resolution(
  pluginKey: string,
  companyId: string,
  declaration: PluginManagedSkillDeclaration,
  skill: CompanySkill | null,
  status: PluginManagedSkillResolution["status"],
  defaultDrift: PluginManagedSkillResolution["defaultDrift"] = null,
): PluginManagedSkillResolution {
  return {
    pluginKey,
    resourceKind: "skill",
    resourceKey: declaration.skillKey,
    companyId,
    skillId: skill?.id ?? null,
    skill,
    status,
    defaultDrift,
  };
}

function managedSkills(
  db: Db,
  options: PluginManagedSkillServiceOptions,
  packageDb = db,
) {
  const skills = companySkillService(db, { packageDb });

  function declarationFor(skillKey: string) {
    const declaration = options.manifest?.skills?.find((skill) => skill.skillKey === skillKey);
    if (!declaration) {
      throw notFound(`Managed skill declaration not found: ${skillKey}`);
    }
    return declaration;
  }

  async function getBinding(companyId: string, skillKey: string) {
    return db
      .select()
      .from(pluginManagedResources)
      .where(and(
        eq(pluginManagedResources.companyId, companyId),
        eq(pluginManagedResources.pluginId, options.pluginId),
        eq(pluginManagedResources.resourceKind, MANAGED_SKILL_RESOURCE_KIND),
        eq(pluginManagedResources.resourceKey, skillKey),
      ))
      .then((rows) => rows[0] ?? null);
  }

  async function upsertBinding(
    companyId: string,
    declaration: PluginManagedSkillDeclaration,
    skillId: string,
  ) {
    const defaultsJson = buildSkillDefaults(options.pluginKey, declaration);
    const existing = await getBinding(companyId, declaration.skillKey);
    if (existing) {
      if (
        existing.resourceId === skillId &&
        stableJson(existing.defaultsJson) === stableJson(defaultsJson)
      ) {
        return existing;
      }
      return db
        .update(pluginManagedResources)
        .set({
          resourceId: skillId,
          defaultsJson,
          updatedAt: new Date(),
        })
        .where(eq(pluginManagedResources.id, existing.id))
        .returning()
        .then((rows) => rows[0]);
    }
    return db
      .insert(pluginManagedResources)
      .values({
        companyId,
        pluginId: options.pluginId,
        pluginKey: options.pluginKey,
        resourceKind: MANAGED_SKILL_RESOURCE_KIND,
        resourceKey: declaration.skillKey,
        resourceId: skillId,
        defaultsJson,
      })
      .returning()
      .then((rows) => rows[0]);
  }

  async function getSkill(companyId: string, skillId: string) {
    return skills.getById(companyId, skillId);
  }

  async function managedSkillDefaultDrift(
    companyId: string,
    skill: CompanySkill | null,
    declaration: PluginManagedSkillDeclaration,
  ): Promise<PluginManagedSkillResolution["defaultDrift"]> {
    if (!skill) return null;
    const declaredFiles = buildDeclaredSkillFiles(options.pluginKey, declaration);
    const currentFiles: Record<string, string | null> = { "SKILL.md": skill.markdown };
    const paths = new Set([...Object.keys(declaredFiles), ...skill.fileInventory.map(file => file.path)]);
    if (paths.size > 1 && skill.currentVersionId) {
      const version = await skills.getVersion(companyId, skill.id, skill.currentVersionId);
      for (const file of version?.fileInventory ?? []) {
        if (file.path !== "SKILL.md") currentFiles[file.path] = file.content;
      }
    }
    const changedFiles = [...paths]
      .filter((filePath) => (currentFiles[filePath] ?? null) !== (declaredFiles[filePath] ?? null))
      .sort((left, right) => left.localeCompare(right));
    return changedFiles.length > 0 ? { changedFiles } : null;
  }

  async function resolvedSkill(
    companyId: string,
    declaration: PluginManagedSkillDeclaration,
    skill: CompanySkill | null,
    status: PluginManagedSkillResolution["status"],
  ) {
    return resolution(
      options.pluginKey,
      companyId,
      declaration,
      skill,
      status,
      await managedSkillDefaultDrift(companyId, skill, declaration),
    );
  }

  async function importDeclaredSkill(
    companyId: string,
    declaration: PluginManagedSkillDeclaration,
    mode: "reconcile" | "reset",
  ) {
    const beforeByKey = mode === "reconcile"
      ? await skills.getByKey(companyId, canonicalSkillKey(options.pluginKey, declaration.skillKey))
      : null;
    if (beforeByKey) {
      if (beforeByKey.metadata?.skillSourceState === "removed") {
        await db.update(companySkills).set({ metadata: sql`${companySkills.metadata} - 'skillSourceState'`, updatedAt: new Date() })
          .where(and(eq(companySkills.companyId, companyId), eq(companySkills.id, beforeByKey.id)));
        delete beforeByKey.metadata.skillSourceState;
      }
      await upsertBinding(companyId, declaration, beforeByKey.id);
      return { skill: beforeByKey, status: "relinked" as const };
    }
    const results = await skills.importPackageFiles(
      companyId,
      buildPackageFiles(options.pluginKey, declaration),
      { onConflict: "replace", allowSlugCollision: true, skipInventoryRefresh: true },
    );
    const imported = results.find((result) =>
      result.skill.key === canonicalSkillKey(options.pluginKey, declaration.skillKey)
      || result.originalSlug === (declaration.slug ?? declaration.skillKey)
      || result.originalSlug === declaration.skillKey
    )?.skill ?? results[0]?.skill ?? null;
    if (!imported) {
      throw notFound(`Managed skill was not imported: ${declaration.skillKey}`);
    }
    await upsertBinding(companyId, declaration, imported.id);
    const status: PluginManagedSkillResolution["status"] = mode === "reset" ? "reset" : "created";
    return { skill: imported, status };
  }

  async function get(skillKey: string, companyId: string) {
    const declaration = declarationFor(skillKey);
    const binding = await getBinding(companyId, skillKey);
    if (!binding) return resolvedSkill(companyId, declaration, null, "missing");
    const skill = await getSkill(companyId, binding.resourceId);
    return resolvedSkill(companyId, declaration, skill, skill ? "resolved" : "missing");
  }

  async function reconcile(skillKey: string, companyId: string) {
    const declaration = declarationFor(skillKey);
    const current = await get(skillKey, companyId);
    if (current.skill) {
      await upsertBinding(companyId, declaration, current.skill.id);
      return current;
    }
    const imported = await importDeclaredSkill(companyId, declaration, "reconcile");
    await logActivity(db, {
      companyId,
      actorType: "plugin",
      actorId: options.pluginId,
      action: "plugin.managed_skill.reconciled",
      entityType: "company_skill",
      entityId: imported.skill.id,
      details: {
        sourcePluginKey: options.pluginKey,
        managedResourceKey: declaration.skillKey,
        status: imported.status,
      },
    });
    return resolvedSkill(companyId, declaration, imported.skill, imported.status);
  }

  async function reset(skillKey: string, companyId: string) {
    const declaration = declarationFor(skillKey);
    const imported = await importDeclaredSkill(companyId, declaration, "reset");
    await logActivity(db, {
      companyId,
      actorType: "plugin",
      actorId: options.pluginId,
      action: "plugin.managed_skill.reset",
      entityType: "company_skill",
      entityId: imported.skill.id,
      details: {
        sourcePluginKey: options.pluginKey,
        managedResourceKey: declaration.skillKey,
      },
    });
    return resolvedSkill(companyId, declaration, imported.skill, "reset");
  }

  return { get, reconcile, reset, declarationFor };
}

export function pluginManagedSkillService(db: Db, options: PluginManagedSkillServiceOptions) {
  const { get, declarationFor } = managedSkills(db, options);
  function write(skillKey: string, companyId: string, operation: "reconcile" | "reset") {
    const declaration = declarationFor(skillKey);
    return db.transaction(async tx => {
      const [plugin] = await tx.select({ manifest: plugins.manifestJson, status: plugins.status })
        .from(plugins).where(eq(plugins.id, options.pluginId)).for("share");
      const live = plugin?.manifest.skills?.find(skill => skill.skillKey === skillKey);
      if (!live || plugin.status === "uninstalled" || stableJson(live) !== stableJson(declaration)) {
        throw conflict("Plugin skill declaration changed. Reload before retrying.");
      }
      await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`environment-skill:${companyId}:${options.pluginId}:${skillKey}`}, 0))`);
      return managedSkills(tx as unknown as Db, options, db)[operation](skillKey, companyId);
    });
  }
  return {
    get, reconcile: (key: string, companyId: string) => write(key, companyId, "reconcile"),
    reset: (key: string, companyId: string) => write(key, companyId, "reset"),
  };
}
