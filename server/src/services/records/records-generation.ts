import { and, count, eq, gt } from "drizzle-orm";
import { recordChanges } from "@paperclipai/db";
import type { DbOrTx } from "./common.js";

export async function isGenerationCurrent(
  tx: DbOrTx,
  record: { id: string; companyId: string; generation: number },
  expected: number,
): Promise<boolean> {
  if (record.generation <= expected) return record.generation === expected;
  const [row] = await tx
    .select({ documentSaves: count() })
    .from(recordChanges)
    .where(and(
      eq(recordChanges.companyId, record.companyId),
      eq(recordChanges.recordId, record.id),
      gt(recordChanges.generation, expected),
      eq(recordChanges.eventKind, "document_updated"),
    ));
  return row?.documentSaves === record.generation - expected;
}
