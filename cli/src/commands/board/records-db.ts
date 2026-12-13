import pc from "picocolors";
import type { Command } from "commander";
import {
  RECORD_DATABASE_ACCESS_MODES,
  RECORD_PERMISSION_PRINCIPAL_TYPES,
  RECORD_RELATION_CARDINALITIES,
  type RecordDatabaseAccessMode,
  type RecordDatabasePermissionGrantDto,
  type RecordPermissionPrincipalType,
  type RecordRelationCardinality,
} from "@paperclipai/shared";
import {
  addBoardClientOptions,
  collectOption,
  handleBoardError,
  resolveBoardClient,
  type BoardCommonOptions,
} from "./client.js";
import {
  formatDatabaseDetailOutput,
  formatDatabaseListOutput,
  humanizeSlugLabel,
  parseNaturalKeyFlag,
  parseRecordColumnSpec,
  parseSelectOptionTokens,
} from "./records-helpers.js";

async function runDatabasesList(
  prefixArg: string | undefined,
  opts: BoardCommonOptions & { prefix?: string; includeArchived?: boolean },
): Promise<void> {
  try {
    const resolved = resolveBoardClient(opts);
    const prefix = opts.prefix ?? prefixArg;
    const res = await resolved.client.records.databases.list({
      ...(prefix ? { prefix } : {}),
      ...(opts.includeArchived ? { includeArchived: true } : {}),
    });
    if (resolved.json) {
      console.log(JSON.stringify(res, null, 2));
      return;
    }
    if (resolved.quiet) {
      for (const db of res.databases) {
        console.log(db.path);
      }
      return;
    }
    formatDatabaseListOutput(res);
  } catch (err) {
    handleBoardError(err, opts);
  }
}

export function registerRecordDatabaseSubcommands(recordsCmd: Command): void {
  const dbCmd = addBoardClientOptions(
    recordsCmd
      .command("db")
      .description("Define, inspect, and evolve company Record Databases")
      .argument("[prefix]", "Optional folder slash-prefix filter (e.g. aeo/)")
      .option("--prefix <prefix>", "Filter databases by folder slash-prefix (e.g. aeo/)")
      .option("--include-archived", "Include archived databases")
      .action(
        async (
          prefixArg: string | undefined,
          opts: BoardCommonOptions & { prefix?: string; includeArchived?: boolean },
        ) => {
          await runDatabasesList(prefixArg, opts);
        },
      ),
  );

  addBoardClientOptions(
    dbCmd
      .command("list")
      .description("List Record Databases with derived folder summary and counts")
      .argument("[prefix]", "Optional folder slash-prefix filter (e.g. aeo/)")
      .option("--prefix <prefix>", "Filter databases by folder slash-prefix (e.g. aeo/)")
      .option("--include-archived", "Include archived databases")
      .action(
        async (
          prefixArg: string | undefined,
          opts: BoardCommonOptions & { prefix?: string; includeArchived?: boolean },
        ) => {
          await runDatabasesList(prefixArg, opts);
        },
      ),
  );

  addBoardClientOptions(
    dbCmd
      .command("create")
      .description("Create a Record Database at a slash-path (lazily creating folder prefixes)")
      .argument("<path>", "Database slash-path (e.g. competitors or aeo/search-queries)")
      .option("--name <name>", "Human display name (defaults to humanized path leaf)")
      .option("--singular-name <name>", "Optional singular noun for records")
      .option("--description <text>", "Database description")
      .option("--instructions <text>", "Standing agent instructions for maintaining this database")
      .option("--icon <icon>", "Semantic icon key")
      .option(
        "--column <spec>",
        "Repeatable column spec (e.g. status:status=idea,drafting,published or volume:number)",
        collectOption,
        [],
      )
      .option(
        "--natural-key <cols>",
        "Natural key columns for automatic upsert ('title' and/or comma-separated column keys)",
      )
      .option("--access-mode <mode>", "Access mode (company_open or restricted)")
      .action(
        async (
          dbPath: string,
          opts: BoardCommonOptions & {
            name?: string;
            singularName?: string;
            description?: string;
            instructions?: string;
            icon?: string;
            column?: string[];
            naturalKey?: string;
            accessMode?: string;
          },
        ) => {
          try {
            const resolved = resolveBoardClient(opts);
            const columns = (opts.column ?? []).map((spec) => parseRecordColumnSpec(spec));
            const nk = opts.naturalKey ? parseNaturalKeyFlag(opts.naturalKey) : undefined;
            if (
              opts.accessMode &&
              !(RECORD_DATABASE_ACCESS_MODES as readonly string[]).includes(opts.accessMode)
            ) {
              throw new Error(
                `Invalid --access-mode "${opts.accessMode}" (expected company_open or restricted)`,
              );
            }

            const created = await resolved.client.records.databases.create({
              path: dbPath,
              name: opts.name?.trim() || humanizeSlugLabel(dbPath),
              ...(opts.singularName !== undefined ? { singularName: opts.singularName } : {}),
              ...(opts.description !== undefined ? { description: opts.description } : {}),
              ...(opts.instructions !== undefined ? { instructions: opts.instructions } : {}),
              ...(opts.icon !== undefined ? { icon: opts.icon } : {}),
              ...(columns.length > 0 ? { columns } : {}),
              ...(nk
                ? {
                    useTitleInNaturalKey: nk.useTitleInNaturalKey,
                    ...(nk.naturalKeyColumns.length > 0
                      ? { naturalKeyColumns: nk.naturalKeyColumns }
                      : {}),
                  }
                : {}),
              ...(opts.accessMode
                ? { accessMode: opts.accessMode as RecordDatabaseAccessMode }
                : {}),
            });

            if (resolved.json) {
              console.log(JSON.stringify(created, null, 2));
              return;
            }
            if (resolved.quiet) {
              console.log(created.path);
              return;
            }
            console.log(
              `${pc.green("Created")} record database ${pc.cyan(created.path)} (${created.name}, ${created.columns.length} columns)`,
            );
          } catch (err) {
            handleBoardError(err, opts);
          }
        },
      ),
  );

  addBoardClientOptions(
    dbCmd
      .command("get")
      .alias("inspect")
      .description("Inspect a Record Database's columns, views, natural keys, instructions, and JSON Schema")
      .argument("<path-or-id>", "Database slash-path (e.g. aeo/search-queries) or UUID")
      .option("--schema", "Output the derived Draft 2020-12 JSON Schema")
      .option("--include-archived-columns", "Include archived columns")
      .action(
        async (
          dbRef: string,
          opts: BoardCommonOptions & { schema?: boolean; includeArchivedColumns?: boolean },
        ) => {
          try {
            const resolved = resolveBoardClient(opts);
            const detail = await resolved.client.records.databases.get(dbRef, {
              ...(opts.includeArchivedColumns ? { includeArchivedColumns: true } : {}),
            });
            if (opts.schema) {
              console.log(JSON.stringify(detail.derivedJsonSchema, null, 2));
              return;
            }
            if (resolved.json) {
              console.log(JSON.stringify(detail, null, 2));
              return;
            }
            if (resolved.quiet) {
              console.log(detail.id);
              return;
            }
            formatDatabaseDetailOutput(detail);
          } catch (err) {
            handleBoardError(err, opts);
          }
        },
      ),
  );

  addBoardClientOptions(
    dbCmd
      .command("update")
      .description("Update Record Database path, metadata, natural keys, or archive state")
      .argument("<path-or-id>", "Database slash-path or UUID")
      .option("--path <new-path>", "Move/rename database slash-path")
      .option("--name <name>", "Display name")
      .option("--singular-name <name>", "Singular noun")
      .option("--description <text>", "Database description")
      .option("--instructions <text>", "Standing agent instructions")
      .option("--natural-key <cols>", "Natural key columns ('title', comma-separated keys, or 'none')")
      .option("--access-mode <mode>", "Access mode (company_open or restricted)")
      .option("--archive", "Archive database")
      .option("--unarchive", "Restore archived database")
      .action(
        async (
          dbRef: string,
          opts: BoardCommonOptions & {
            path?: string;
            name?: string;
            singularName?: string;
            description?: string;
            instructions?: string;
            naturalKey?: string;
            accessMode?: string;
            archive?: boolean;
            unarchive?: boolean;
          },
        ) => {
          try {
            const resolved = resolveBoardClient(opts);
            if (opts.archive && opts.unarchive) {
              throw new Error("Cannot combine --archive and --unarchive");
            }
            if (
              opts.accessMode &&
              !(RECORD_DATABASE_ACCESS_MODES as readonly string[]).includes(opts.accessMode)
            ) {
              throw new Error(
                `Invalid --access-mode "${opts.accessMode}" (expected company_open or restricted)`,
              );
            }
            const nk = opts.naturalKey !== undefined ? parseNaturalKeyFlag(opts.naturalKey) : undefined;
            const updated = await resolved.client.records.databases.update(dbRef, {
              ...(opts.path !== undefined ? { path: opts.path } : {}),
              ...(opts.name !== undefined ? { name: opts.name } : {}),
              ...(opts.singularName !== undefined ? { singularName: opts.singularName } : {}),
              ...(opts.description !== undefined ? { description: opts.description } : {}),
              ...(opts.instructions !== undefined ? { instructions: opts.instructions } : {}),
              ...(nk
                ? {
                    useTitleInNaturalKey: nk.useTitleInNaturalKey,
                    naturalKeyColumns: nk.naturalKeyColumns,
                  }
                : {}),
              ...(opts.accessMode
                ? { accessMode: opts.accessMode as RecordDatabaseAccessMode }
                : {}),
              ...(opts.archive ? { archived: true } : opts.unarchive ? { archived: false } : {}),
            });
            if (resolved.json) {
              console.log(JSON.stringify(updated, null, 2));
              return;
            }
            if (resolved.quiet) {
              console.log(updated.path);
              return;
            }
            console.log(`${pc.green("Updated")} record database ${pc.cyan(updated.path)}`);
          } catch (err) {
            handleBoardError(err, opts);
          }
        },
      ),
  );

  addBoardClientOptions(
    dbCmd
      .command("rename-folder")
      .description("Atomically move/rename all Record Databases under a folder prefix")
      .argument("<from-prefix>", "Current folder prefix (e.g. aeo)")
      .argument("<to-prefix>", "Destination folder prefix (e.g. growth)")
      .action(async (fromPrefix: string, toPrefix: string, opts: BoardCommonOptions) => {
        try {
          const resolved = resolveBoardClient(opts);
          const result = await resolved.client.records.databases.renameFolder(fromPrefix, toPrefix);
          if (resolved.json) {
            console.log(JSON.stringify(result, null, 2));
            return;
          }
          console.log(
            `${pc.green("Moved")} ${result.movedCount} database(s) from ${pc.cyan(`${result.fromPrefix}/`)} to ${pc.cyan(`${result.toPrefix}/`)}`,
          );
        } catch (err) {
          handleBoardError(err, opts);
        }
      }),
  );

  addBoardClientOptions(
    dbCmd
      .command("add-column")
      .description("Add a typed or bidirectional relation column to a Record Database")
      .argument("<db-path-or-id>", "Database slash-path or UUID")
      .argument("<column-spec>", "Column spec (e.g. target_rank:number or posts:relation=aeo/blog-posts:many)")
      .option("--name <name>", "Display column header")
      .option("--description <text>", "Field-level description")
      .option("--required", "Mark column as required")
      .option("--reverse-name <name>", "Display name for the paired reverse relation column")
      .option("--reverse-key <key>", "Column key for the paired reverse relation column")
      .option("--reverse-cardinality <card>", "Cardinality for reverse relation (one or many)")
      .action(
        async (
          dbRef: string,
          columnSpec: string,
          opts: BoardCommonOptions & {
            name?: string;
            description?: string;
            required?: boolean;
            reverseName?: string;
            reverseKey?: string;
            reverseCardinality?: string;
          },
        ) => {
          try {
            const resolved = resolveBoardClient(opts);
            if (
              opts.reverseCardinality &&
              !(RECORD_RELATION_CARDINALITIES as readonly string[]).includes(opts.reverseCardinality)
            ) {
              throw new Error(
                `Invalid --reverse-cardinality "${opts.reverseCardinality}" (expected "one" or "many")`,
              );
            }
            const dto = parseRecordColumnSpec(columnSpec, {
              name: opts.name,
              description: opts.description,
              required: opts.required,
              reverseColumnName: opts.reverseName,
              reverseColumnKey: opts.reverseKey,
              reverseCardinality: opts.reverseCardinality as RecordRelationCardinality | undefined,
            });
            const result = await resolved.client.records.databases.addColumn(dbRef, dto);
            if (resolved.json) {
              console.log(JSON.stringify(result, null, 2));
              return;
            }
            if (resolved.quiet) {
              console.log(result.column.key);
              return;
            }
            const reverseNote = result.pairedColumn
              ? pc.dim(` (paired reverse column: ${result.pairedColumn.key})`)
              : "";
            console.log(
              `${pc.green("Added")} column ${pc.cyan(result.column.key)} (${result.column.kind}) to ${pc.cyan(result.database.path)}${reverseNote}`,
            );
          } catch (err) {
            handleBoardError(err, opts);
          }
        },
      ),
  );

  addBoardClientOptions(
    dbCmd
      .command("update-column")
      .description("Rename, reconfigure, add options to, archive, or restore a column")
      .argument("<db-path-or-id>", "Database slash-path or UUID")
      .argument("<col-key-or-id>", "Column key or UUID")
      .option("--key <new-key>", "Rename column key")
      .option("--name <new-name>", "Rename column display header")
      .option("--description <text>", "Column description")
      .option("--required", "Mark column as required")
      .option("--no-required", "Mark column as optional")
      .option("--archive", "Soft-archive column")
      .option("--restore", "Restore an archived column")
      .option("--add-option <opt>", "Append select/multi_select/status option(s)", collectOption, [])
      .action(
        async (
          dbRef: string,
          colRef: string,
          opts: BoardCommonOptions & {
            key?: string;
            name?: string;
            description?: string;
            required?: boolean;
            archive?: boolean;
            restore?: boolean;
            addOption?: string[];
          },
          cmd: Command,
        ) => {
          try {
            const resolved = resolveBoardClient(opts);
            if (opts.archive && opts.restore) {
              throw new Error("Cannot combine --archive and --restore");
            }

            let configUpdate: { options: ReturnType<typeof parseSelectOptionTokens> } | undefined;
            if (opts.addOption && opts.addOption.length > 0) {
              const dbDetail = await resolved.client.records.databases.get(dbRef, {
                includeArchivedColumns: true,
              });
              const allCols = [...dbDetail.columns, ...(dbDetail.archivedColumns ?? [])];
              const existingCol = allCols.find(
                (c) => c.id === colRef || c.key === colRef.toLowerCase(),
              );
              if (!existingCol) {
                throw new Error(`Column "${colRef}" not found on database "${dbDetail.path}"`);
              }
              if (
                existingCol.kind !== "select" &&
                existingCol.kind !== "multi_select" &&
                existingCol.kind !== "status"
              ) {
                throw new Error(
                  `--add-option is only valid on select, multi_select, or status columns ("${existingCol.key}" is "${existingCol.kind}")`,
                );
              }
              const added = parseSelectOptionTokens(opts.addOption.join(","), existingCol.kind);
              const existingOpts = (existingCol.config.options ?? []).map((o) => ({
                id: o.id,
                key: o.key,
                label: o.label,
                ...(o.tone ? { tone: o.tone } : {}),
                ...("group" in o ? { group: o.group } : {}),
              }));
              const seenKeys = new Set(existingOpts.map((o) => o.key.toLowerCase()));
              for (const item of added) {
                const k = (item.key ?? item.label).toLowerCase();
                if (!seenKeys.has(k)) {
                  seenKeys.add(k);
                  existingOpts.push({
                    id: undefined as unknown as string,
                    key: item.key ?? k,
                    label: item.label,
                    ...(item.tone ? { tone: item.tone } : {}),
                    ...(item.group ? { group: item.group } : {}),
                  });
                }
              }
              configUpdate = {
                options: existingOpts.map((o) => ({
                  ...(o.id ? { id: o.id } : {}),
                  key: o.key,
                  label: o.label,
                  ...(o.tone ? { tone: o.tone } : {}),
                  ...(o.group ? { group: o.group } : {}),
                })),
              };
            }

            const reqSource = cmd.getOptionValueSource("required");
            const hasRequiredFlag = reqSource === "cli";

            const result = await resolved.client.records.databases.updateColumn(dbRef, colRef, {
              ...(opts.key !== undefined ? { key: opts.key } : {}),
              ...(opts.name !== undefined ? { name: opts.name } : {}),
              ...(opts.description !== undefined ? { description: opts.description } : {}),
              ...(hasRequiredFlag && opts.required !== undefined
                ? { required: opts.required }
                : {}),
              ...(opts.archive ? { archived: true } : opts.restore ? { archived: false } : {}),
              ...(configUpdate ? { config: configUpdate } : {}),
            });

            if (resolved.json) {
              console.log(JSON.stringify(result, null, 2));
              return;
            }
            if (resolved.quiet) {
              console.log(result.column.key);
              return;
            }
            console.log(
              `${pc.green("Updated")} column ${pc.cyan(result.column.key)} on ${pc.cyan(result.database.path)}`,
            );
          } catch (err) {
            handleBoardError(err, opts);
          }
        },
      ),
  );

  addBoardClientOptions(
    dbCmd
      .command("permissions")
      .description("Inspect or update private access mode and sharing grants on a Record Database")
      .argument("<db-path-or-id>", "Database slash-path or UUID")
      .option("--access-mode <mode>", "Set access mode (company_open or restricted)")
      .option(
        "--grant <spec>",
        "Repeatable grant (<user|agent|role>:<principal-id>[:view|edit|manage], defaults to edit)",
        collectOption,
        [],
      )
      .option(
        "--revoke <spec>",
        "Repeatable revoke (<user|agent|role>:<principal-id>)",
        collectOption,
        [],
      )
      .option("--clear-grants", "Remove all existing per-principal grants before applying --grant")
      .action(
        async (
          dbRef: string,
          opts: BoardCommonOptions & {
            accessMode?: string;
            grant?: string[];
            revoke?: string[];
            clearGrants?: boolean;
          },
        ) => {
          try {
            const resolved = resolveBoardClient(opts);
            if (
              opts.accessMode &&
              !(RECORD_DATABASE_ACCESS_MODES as readonly string[]).includes(opts.accessMode)
            ) {
              throw new Error(
                `Invalid --access-mode "${opts.accessMode}" (expected company_open or restricted)`,
              );
            }

            const grantsToAdd = opts.grant ?? [];
            const grantsToRevoke = opts.revoke ?? [];
            const isMutation =
              Boolean(opts.accessMode) ||
              Boolean(opts.clearGrants) ||
              grantsToAdd.length > 0 ||
              grantsToRevoke.length > 0;

            let current = await resolved.client.records.databases.getPermissions(dbRef);
            if (!isMutation) {
              if (resolved.json) {
                console.log(JSON.stringify(current, null, 2));
                return;
              }
              if (resolved.quiet) {
                console.log(current.accessMode);
                return;
              }
              console.log(
                `${pc.bold("Access mode:")} ${pc.cyan(current.accessMode)}  ${pc.dim(`(databaseId=${current.databaseId})`)}`,
              );
              if (current.permissions.length === 0) {
                console.log(pc.dim("  (no explicit principal grants)"));
              } else {
                for (const grant of current.permissions) {
                  const level = grant.canManageSchema
                    ? "manage"
                    : grant.canCreate || grant.canUpdate || grant.canDelete
                      ? "edit"
                      : "view";
                  console.log(
                    `  ${pc.cyan(`${grant.principalType}:${grant.principalId}`)}  ${pc.bold(level)}`,
                  );
                }
              }
              return;
            }

            if (
              opts.accessMode === "restricted" &&
              current.accessMode !== "restricted"
            ) {
              await resolved.client.records.databases.update(dbRef, {
                accessMode: "restricted",
              });
              current = await resolved.client.records.databases.getPermissions(dbRef);
            }

            const grantMap = new Map<string, RecordDatabasePermissionGrantDto>();
            if (!opts.clearGrants) {
              for (const existing of current.permissions) {
                grantMap.set(`${existing.principalType}:${existing.principalId}`, {
                  principalType: existing.principalType,
                  principalId: existing.principalId,
                  canRead: existing.canRead,
                  canCreate: existing.canCreate,
                  canUpdate: existing.canUpdate,
                  canDelete: existing.canDelete,
                  canManageSchema: existing.canManageSchema,
                });
              }
            }

            for (const rawRevoke of grantsToRevoke) {
              const colonIdx = rawRevoke.indexOf(":");
              if (colonIdx <= 0) {
                throw new Error(
                  `Invalid --revoke "${rawRevoke}": expected <user|agent|role>:<principal-id>`,
                );
              }
              const pType = rawRevoke.slice(0, colonIdx).trim().toLowerCase();
              const pId = rawRevoke.slice(colonIdx + 1).trim();
              if (
                !pId ||
                !(RECORD_PERMISSION_PRINCIPAL_TYPES as readonly string[]).includes(pType)
              ) {
                throw new Error(
                  `Invalid --revoke "${rawRevoke}": expected <user|agent|role>:<principal-id>`,
                );
              }
              grantMap.delete(`${pType}:${pId}`);
            }

            for (const rawGrant of grantsToAdd) {
              const firstColon = rawGrant.indexOf(":");
              if (firstColon <= 0) {
                throw new Error(
                  `Invalid --grant "${rawGrant}": expected <user|agent|role>:<principal-id>[:view|edit|manage]`,
                );
              }
              const pType = rawGrant.slice(0, firstColon).trim().toLowerCase();
              if (!(RECORD_PERMISSION_PRINCIPAL_TYPES as readonly string[]).includes(pType)) {
                throw new Error(
                  `Invalid principal type "${pType}" in --grant "${rawGrant}" (expected user, agent, or role)`,
                );
              }
              const rest = rawGrant.slice(firstColon + 1).trim();
              let pId = rest;
              let level: "view" | "edit" | "manage" = "edit";
              const lastColon = rest.lastIndexOf(":");
              if (lastColon > 0) {
                const maybeLevel = rest.slice(lastColon + 1).trim().toLowerCase();
                if (maybeLevel === "view" || maybeLevel === "edit" || maybeLevel === "manage") {
                  pId = rest.slice(0, lastColon).trim();
                  level = maybeLevel;
                }
              }
              if (!pId) {
                throw new Error(
                  `Invalid --grant "${rawGrant}": principal id must not be empty`,
                );
              }
              grantMap.set(`${pType}:${pId}`, {
                principalType: pType as RecordPermissionPrincipalType,
                principalId: pId,
                canRead: true,
                canCreate: level !== "view",
                canUpdate: level !== "view",
                canDelete: level !== "view",
                canManageSchema: level === "manage",
              });
            }

            const updated = await resolved.client.records.databases.setPermissions(dbRef, {
              accessMode: (opts.accessMode as RecordDatabaseAccessMode | undefined) ?? current.accessMode,
              permissions: [...grantMap.values()],
            });

            if (resolved.json) {
              console.log(JSON.stringify(updated, null, 2));
              return;
            }
            if (resolved.quiet) {
              console.log(updated.accessMode);
              return;
            }
            console.log(
              `${pc.green("Updated")} permissions (${pc.cyan(updated.accessMode)}, ${updated.permissions.length} grant(s))`,
            );
          } catch (err) {
            handleBoardError(err, opts);
          }
        },
      ),
  );
}
