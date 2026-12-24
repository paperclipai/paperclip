import { sql } from "drizzle-orm";
import { withDedicatedDbConnection, type Db } from "@paperclipai/db";

// Simulate an older server during rolling upgrades. New readers must finish
// while the previous release still holds this exclusive advisory lock.
export function holdLegacySkillLock(db: Db, companyId: string, hold: () => Promise<void>) {
  return withDedicatedDbConnection(db, connection => connection.transaction(async tx => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`skill_version_cache:${companyId}`}, 0))`);
    await hold();
  }));
}
