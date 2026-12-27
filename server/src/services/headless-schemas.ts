import { and, asc, eq } from "drizzle-orm";
import { z } from "zod";
import type { Db } from "@paperclipai/db";
import { companySchemas } from "@paperclipai/db";
import {
  assertSafeRegexPattern,
  BUILT_IN_COMPANY_SCHEMAS,
  canonicalizeJsonSchema,
  createCompanySchemaInputSchema,
  parseSchemaRef,
  schemaBlockSchema,
  validateAgainstJsonSchema,
  type CompanySchemaView,
  type JsonSchemaObject,
  type SchemaBlock,
} from "@paperclipai/shared";
import { badRequest, conflict, notFound, unprocessable } from "../errors.js";
import { logActivity, publishActivity, type ActivityPublication } from "./activity-log.js";
import { enforceHeadlessScopes, type DbOrTx, type HeadlessActorContext } from "./headless-common.js";

const BUILT_IN_CREATED_AT = "1970-01-01T00:00:00.000Z";

function builtInSchemaToView(
  entry: (typeof BUILT_IN_COMPANY_SCHEMAS)[number],
): CompanySchemaView {
  return {
    id: `builtin:${entry.ref}`,
    companyId: null,
    name: entry.name,
    version: entry.version,
    ref: entry.ref,
    description: entry.description,
    jsonSchema: entry.jsonSchema,
    builtIn: true,
    createdAt: BUILT_IN_CREATED_AT,
  };
}

function customSchemaRowToView(
  row: typeof companySchemas.$inferSelect,
): CompanySchemaView {
  return {
    id: row.id,
    companyId: row.companyId,
    name: row.name,
    version: row.version,
    ref: `${row.name}@${row.version}`,
    description: row.description ?? null,
    jsonSchema: row.jsonSchema as JsonSchemaObject,
    builtIn: false,
    createdAt: row.createdAt.toISOString(),
  };
}

function findBuiltInSchema(name: string, version: number): CompanySchemaView | null {
  const match = BUILT_IN_COMPANY_SCHEMAS.find(
    (b) => b.name === name && b.version === version,
  );
  return match ? builtInSchemaToView(match) : null;
}

async function findCustomSchema(
  dbOrTx: DbOrTx,
  companyId: string,
  name: string,
  version: number,
): Promise<CompanySchemaView | null> {
  const [row] = await dbOrTx
    .select()
    .from(companySchemas)
    .where(
      and(
        eq(companySchemas.companyId, companyId),
        eq(companySchemas.name, name),
        eq(companySchemas.version, version),
      ),
    )
    .limit(1);
  return row ? customSchemaRowToView(row) : null;
}

async function resolveSchemaView(
  dbOrTx: DbOrTx,
  companyId: string,
  name: string,
  version: number,
): Promise<CompanySchemaView | null> {
  const custom = await findCustomSchema(dbOrTx, companyId, name, version);
  if (custom) return custom;
  return findBuiltInSchema(name, version);
}

export function formatBlocksAsFencedJson(blocks: SchemaBlock[]): string {
  return blocks
    .map(
      (b) =>
        `\`\`\`json\n${JSON.stringify(
          { schema: `${b.schema}@${b.version}`, data: b.data },
          null,
          2,
        )}\n\`\`\``,
    )
    .join("\n\n");
}

export async function listCompanySchemas(
  dbOrTx: DbOrTx,
  companyId: string,
  actor?: HeadlessActorContext,
): Promise<CompanySchemaView[]> {
  if (actor) {
    enforceHeadlessScopes(actor, { action: "read" });
  }
  const rows = await dbOrTx
    .select()
    .from(companySchemas)
    .where(eq(companySchemas.companyId, companyId))
    .orderBy(asc(companySchemas.name), asc(companySchemas.version));

  const customViews = rows.map(customSchemaRowToView);
  const customRefs = new Set(customViews.map((s) => s.ref));
  const combined: CompanySchemaView[] = [
    ...customViews,
    ...BUILT_IN_COMPANY_SCHEMAS.filter((b) => !customRefs.has(b.ref)).map(
      builtInSchemaToView,
    ),
  ];

  combined.sort((a, b) => {
    const nameCmp = a.name.localeCompare(b.name);
    if (nameCmp !== 0) return nameCmp;
    return a.version - b.version;
  });

  return combined;
}

export async function getCompanySchema(
  dbOrTx: DbOrTx,
  companyId: string,
  ref: string,
  actor?: HeadlessActorContext,
): Promise<CompanySchemaView> {
  if (actor) {
    enforceHeadlessScopes(actor, { action: "read" });
  }
  let parsed: ReturnType<typeof parseSchemaRef>;
  try {
    parsed = parseSchemaRef(ref);
  } catch (err) {
    throw badRequest(
      err instanceof Error ? err.message : `Invalid schema ref "${ref}"`,
      { error: "invalid_schema_ref", code: "invalid_schema_ref", ref },
    );
  }

  const found = await resolveSchemaView(
    dbOrTx,
    companyId,
    parsed.name,
    parsed.version,
  );
  if (!found) {
    throw notFound(`Schema '${parsed.ref}' not found`, {
      error: "schema_not_found",
      code: "schema_not_found",
      ref: parsed.ref,
    });
  }
  return found;
}

function assertSafeJsonSchemaPatterns(node: unknown, path = "$"): void {
  if (Array.isArray(node)) {
    for (let i = 0; i < node.length; i += 1) {
      assertSafeJsonSchemaPatterns(node[i], `${path}[${i}]`);
    }
    return;
  }
  if (!node || typeof node !== "object") return;
  const rec = node as Record<string, unknown>;
  if (typeof rec.pattern === "string") {
    try {
      assertSafeRegexPattern(rec.pattern);
    } catch (err) {
      throw badRequest(
        `${path}.pattern: ${err instanceof Error ? err.message : "Invalid or unsafe regex pattern"}`,
        {
          error: "validation_error",
          code: "validation_error",
        },
      );
    }
  }
  if (rec.properties && typeof rec.properties === "object" && !Array.isArray(rec.properties)) {
    for (const [k, v] of Object.entries(rec.properties as Record<string, unknown>)) {
      assertSafeJsonSchemaPatterns(v, `${path}.properties.${k}`);
    }
  }
  if (rec.items !== undefined) {
    assertSafeJsonSchemaPatterns(rec.items, `${path}.items`);
  }
  if (rec.additionalProperties && typeof rec.additionalProperties === "object") {
    assertSafeJsonSchemaPatterns(rec.additionalProperties, `${path}.additionalProperties`);
  }
}

export async function createCompanySchema(
  db: Db,
  companyId: string,
  actor: HeadlessActorContext,
  rawInput: unknown,
): Promise<{ schema: CompanySchemaView; created: boolean }> {
  enforceHeadlessScopes(actor, { action: "post" });
  const parsedInput = createCompanySchemaInputSchema.safeParse(rawInput);
  if (!parsedInput.success) {
    throw badRequest(
      parsedInput.error.issues
        .map((issue) => `${issue.path.join(".") || "$"}: ${issue.message}`)
        .join("; "),
      {
        error: "validation_error",
        code: "validation_error",
        issues: parsedInput.error.issues,
      },
    );
  }

  const input = parsedInput.data;
  assertSafeJsonSchemaPatterns(input.jsonSchema);
  const parsedRef = input.ref
    ? parseSchemaRef(input.ref)
    : parseSchemaRef(`${input.name!}@${input.version!}`);

  if (
    input.ref &&
    ((input.name && input.name !== parsedRef.name) ||
      (input.version !== undefined && input.version !== parsedRef.version))
  ) {
    throw badRequest("Schema 'ref' disagrees with 'name' or 'version'", {
      error: "validation_error",
      code: "validation_error",
    });
  }

  const incomingCanonical = canonicalizeJsonSchema(input.jsonSchema);
  const builtIn = findBuiltInSchema(parsedRef.name, parsedRef.version);
  if (builtIn) {
    if (canonicalizeJsonSchema(builtIn.jsonSchema) === incomingCanonical) {
      return { schema: builtIn, created: false };
    }
    throw conflict(
      `Built-in schema '${parsedRef.ref}' is immutable; register ${parsedRef.name}@${parsedRef.version + 1} instead`,
      {
        error: "schema_version_immutable",
        code: "schema_version_immutable",
        ref: parsedRef.ref,
      },
    );
  }

  const publications: ActivityPublication[] = [];
  const outcome = await db.transaction(async (tx) => {
    const existing = await findCustomSchema(
      tx,
      companyId,
      parsedRef.name,
      parsedRef.version,
    );
    if (existing) {
      if (canonicalizeJsonSchema(existing.jsonSchema) === incomingCanonical) {
        return { schema: existing, created: false };
      }
      throw conflict(
        `Schema '${parsedRef.ref}' already exists with a different definition; register ${parsedRef.name}@${parsedRef.version + 1} instead`,
        {
          error: "schema_version_immutable",
          code: "schema_version_immutable",
          ref: parsedRef.ref,
        },
      );
    }

    const [inserted] = await tx
      .insert(companySchemas)
      .values({
        companyId,
        name: parsedRef.name,
        version: parsedRef.version,
        description: input.description ?? null,
        jsonSchema: input.jsonSchema,
        createdByAgentId: actor.agentId,
        createdByUserId: actor.agentId ? null : actor.userId,
        createdByProfile: actor.actorProfile,
      })
      .onConflictDoNothing({
        target: [
          companySchemas.companyId,
          companySchemas.name,
          companySchemas.version,
        ],
      })
      .returning();

    if (!inserted) {
      const raced = await findCustomSchema(
        tx,
        companyId,
        parsedRef.name,
        parsedRef.version,
      );
      if (raced && canonicalizeJsonSchema(raced.jsonSchema) === incomingCanonical) {
        return { schema: raced, created: false };
      }
      throw conflict(
        `Schema '${parsedRef.ref}' already exists with a different definition; register ${parsedRef.name}@${parsedRef.version + 1} instead`,
        {
          error: "schema_version_immutable",
          code: "schema_version_immutable",
          ref: parsedRef.ref,
        },
      );
    }

    await logActivity(
      tx as unknown as Db,
      {
        companyId,
        actorType: actor.principalType === "agent" ? "agent" : "user",
        actorId:
          actor.principalType === "agent"
            ? actor.agentId!
            : (actor.userId ?? "local-board"),
        agentId: actor.agentId,
        responsibleUserIdOverride: actor.responsibleUserId,
        action: "schema.created",
        entityType: "company_schema",
        entityId: inserted.id,
        details: {
          ref: parsedRef.ref,
          name: parsedRef.name,
          version: parsedRef.version,
        },
      },
      publications,
    );

    return { schema: customSchemaRowToView(inserted), created: true };
  });

  for (const pub of publications) {
    publishActivity(pub);
  }

  return outcome;
}

const schemaBlockArraySchema = z.array(schemaBlockSchema);

export async function validateSchemaBlocks(
  dbOrTx: DbOrTx,
  companyId: string,
  blocks?: SchemaBlock[],
): Promise<SchemaBlock[]> {
  if (!blocks || blocks.length === 0) return [];

  const parsedBlocks = schemaBlockArraySchema.safeParse(blocks);
  if (!parsedBlocks.success) {
    throw unprocessable(
      parsedBlocks.error.issues
        .map((issue) => `${issue.path.join(".") || "$"}: ${issue.message}`)
        .join("; "),
      {
        error: "schema_validation_failed",
        code: "schema_validation_failed",
        details: parsedBlocks.error.issues.map((i) => i.message),
      },
    );
  }

  const cache = new Map<string, CompanySchemaView>();
  for (const block of parsedBlocks.data) {
    const ref = `${block.schema}@${block.version}`;
    let schemaView = cache.get(ref);
    if (!schemaView) {
      const resolved = await resolveSchemaView(
        dbOrTx,
        companyId,
        block.schema,
        block.version,
      );
      if (!resolved) {
        throw unprocessable(`Unknown schema '${ref}'`, {
          error: "schema_validation_failed",
          code: "schema_validation_failed",
          schema: ref,
          details: [`Unknown schema '${ref}'`],
        });
      }
      schemaView = resolved;
      cache.set(ref, schemaView);
    }

    const check = validateAgainstJsonSchema(schemaView.jsonSchema, block.data);
    if (!check.valid) {
      throw unprocessable(
        `Block '${ref}' failed schema validation: ${check.errors.join("; ")}`,
        {
          error: "schema_validation_failed",
          code: "schema_validation_failed",
          schema: ref,
          details: check.errors,
        },
      );
    }
  }

  return parsedBlocks.data;
}

export async function assertSchemaExists(
  dbOrTx: DbOrTx,
  companyId: string,
  ref: string,
): Promise<string> {
  let parsed: ReturnType<typeof parseSchemaRef>;
  try {
    parsed = parseSchemaRef(ref);
  } catch (err) {
    throw unprocessable(
      err instanceof Error ? err.message : `Invalid schema ref '${ref}'`,
      {
        error: "invalid_schema_ref",
        code: "invalid_schema_ref",
        ref,
      },
    );
  }

  const found = await resolveSchemaView(
    dbOrTx,
    companyId,
    parsed.name,
    parsed.version,
  );
  if (!found) {
    throw unprocessable(`Unknown schema '${parsed.ref}'`, {
      error: "schema_not_found",
      code: "schema_not_found",
      ref: parsed.ref,
    });
  }
  return parsed.ref;
}
