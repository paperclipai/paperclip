import type { Db } from "@paperclipai/db";
import { and, asc, eq, sql } from "drizzle-orm";
import { issues, labels } from "@paperclipai/db";
import type { CreateIssueLabel, UpdateIssueLabel } from "@paperclipai/shared";
import { effectiveLabelCatalogKey, normalizeLabelNameToKvKey } from "@paperclipai/shared";
import { conflict } from "../errors.js";

type Ctx = {
  db: Db;
} & Record<string, any>;

export function createIssueLabelServiceMethods(ctx: Ctx) {
  const { db } = ctx;
  const service: any = new Proxy({}, { get: (_target, prop) => {
    const target: any = ctx.getService();
    const value = target[prop];
    return typeof value === "function" ? value.bind(target) : value;
  } });
  return {
    listLabels: (companyId: string) =>
      db
        .select()
        .from(labels)
        .where(eq(labels.companyId, companyId))
        .orderBy(asc(labels.name), asc(labels.id)),

    getLabelById: (id: string) =>
      db
        .select()
        .from(labels)
        .where(eq(labels.id, id))
        .then((rows) => rows[0] ?? null),

    createLabel: async (
      companyId: string,
      data: CreateIssueLabel,
    ) =>
      db.transaction(async (tx) => {
        const labelValue =
          data.labelValue !== undefined &&
          data.labelValue !== null &&
          data.labelValue.length > 0
            ? data.labelValue
            : null;
        const labelKey =
          data.labelKey ?? normalizeLabelNameToKvKey(data.name ?? "label");
        const name =
          data.name?.trim() ||
          (labelValue ? `${labelKey}=${labelValue}` : labelKey);

        const existingRows = await tx
          .select()
          .from(labels)
          .where(eq(labels.companyId, companyId));

        const matchingKeyVal = existingRows.find((row) => {
          const rowVal =
            row.labelValue && row.labelValue.length > 0 ? row.labelValue : null;
          return (
            effectiveLabelCatalogKey(row) === labelKey && rowVal === labelValue
          );
        });

        const conflictingByName = existingRows.find(
          (row) => row.name === name && row.id !== matchingKeyVal?.id,
        );
        if (conflictingByName) {
          throw conflict(
            `A label named "${name}" already exists for a different key or value`,
          );
        }

        if (matchingKeyVal) {
          const [updated] = await tx
            .update(labels)
            .set({
              name,
              labelKey,
              labelValue,
              color: data.color,
              updatedAt: new Date(),
            })
            .where(eq(labels.id, matchingKeyVal.id))
            .returning();
          return updated;
        }

        const [created] = await tx
          .insert(labels)
          .values({
            companyId,
            name,
            labelKey,
            labelValue,
            color: data.color,
          })
          .returning();
        return created;
      }),

    updateLabel: async (id: string, data: UpdateIssueLabel) =>
      db.transaction(async (tx) => {
        const [existing] = await tx
          .select()
          .from(labels)
          .where(eq(labels.id, id));
        if (!existing) return null;
        const patch: Partial<typeof labels.$inferInsert> = {
          updatedAt: new Date(),
        };
        if (data.name !== undefined) patch.name = data.name.trim();
        if (data.color !== undefined) patch.color = data.color;
        if (!existing.labelKey) {
          patch.labelKey = effectiveLabelCatalogKey(existing);
        }
        const [updated] = await tx
          .update(labels)
          .set(patch)
          .where(eq(labels.id, id))
          .returning();
        return updated ?? null;
      }),

    deleteLabel: async (id: string) => db.transaction(async tx => {
      const [label] = await tx.select().from(labels).where(eq(labels.id, id));
      if (!label) return null;
      if (!label.labelValue || label.labelValue === "") {
        const tagKey = effectiveLabelCatalogKey(label);
        await tx
          .update(issues)
          .set({ kvLabels: sql`${issues.kvLabels} - ${tagKey}` })
          .where(
            and(
              eq(issues.companyId, label.companyId),
              sql`jsonb_exists(${issues.kvLabels}, ${tagKey})`,
              sql`${issues.kvLabels}->>${tagKey} = ''`,
            ),
          );
      }
      return tx.delete(labels).where(eq(labels.id, id)).returning().then(rows => rows[0] ?? null);
    }),
  };
}
