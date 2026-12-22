import type { Db } from "@paperclipai/db";
import type { StorageService } from "../../storage/index.js";
import type { AuthorizationActor } from "../../services/authorization.js";
import { skillAccessService } from "../../services/skill-access.js";
import { publicationAdapter } from "./adapters/publication.js";

export type { SkillContentPublication } from "./adapters/publication.js";

export function skillPublisher(db: Db, packageDb = db, storage?: StorageService, actor?: AuthorizationActor) {
  return publicationAdapter(db, packageDb, storage, (tx, skill) =>
    skillAccessService(tx as unknown as Db, actor).assertSkill(skill.companyId, skill.id));
}

export { currentSkillPackage, currentSkillVersion, runtimeSkillColumns, readInstalledSkills, type InstalledRuntimeSkill } from "./adapters/selection.js";
