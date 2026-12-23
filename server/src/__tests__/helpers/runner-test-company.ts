import { randomBytes } from "node:crypto";
import { companies, type createDb } from "@paperclipai/db";

export async function insertRunnerTestCompany(
  db: ReturnType<typeof createDb>,
  name: string,
  prefix: string,
  firstSuffix = randomBytes(3).readUIntBE(0, 3),
) {
  for (let offset = 0; offset < 8; offset++) {
    const suffix = ((firstSuffix + offset) % (16 ** 6)).toString(16).toUpperCase().padStart(6, "0");
    const [company] = await db.insert(companies)
      .values({ name, issuePrefix: `${prefix}${suffix}` })
      .onConflictDoNothing({ target: companies.issuePrefix })
      .returning();
    if (company) return company;
  }
  throw new Error(`Could not allocate a company issue prefix for ${name} (${prefix})`);
}
