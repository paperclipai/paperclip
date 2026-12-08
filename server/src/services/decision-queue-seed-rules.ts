import { and, eq, type SQLWrapper } from "drizzle-orm";
import { issueWorkProducts } from "@2kfi/db";

export function pullRequestSeedProductCondition(companyId: string | SQLWrapper) {
  return and(eq(issueWorkProducts.companyId, companyId), eq(issueWorkProducts.type, "pull_request"));
}
