import { and, eq, inArray } from "drizzle-orm";
import { toolInvocationResultArtifacts, type Db } from "@paperclipai/db";

export async function deleteResultArtifacts(tx: Db, companyId: string, invocationIds: string[]) {
  await tx.delete(toolInvocationResultArtifacts).where(and(
    eq(toolInvocationResultArtifacts.companyId, companyId),
    inArray(toolInvocationResultArtifacts.invocationId, invocationIds),
  ));
}
