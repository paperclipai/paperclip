import { readFileSync } from "node:fs";
import { basename, extname } from "node:path";
import pc from "picocolors";
import type { Command } from "commander";
import {
  RECORD_ISSUE_LINK_RELATIONSHIPS,
  type CompanyRecordDetail,
  type RecordIssueLinkRelationship,
} from "@paperclipai/shared";
import {
  addBoardClientOptions,
  collectOption,
  handleBoardError,
  readTextInput,
  resolveBoardClient,
  type BoardCommonOptions,
  type ResolvedBoardClient,
} from "./client.js";
import { registerRecordDatabaseSubcommands } from "./records-db.js";
import {
  buildRecordPropertiesFromFlags,
  formatRecordDetailOutput,
  formatRecordsQueryOutput,
  parseRecordExternalRefFlag,
  parseRecordRelationFlag,
  parseRecordSortClauses,
  parseRecordWhereClauses,
} from "./records-helpers.js";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function parsePositiveInt(raw: string, flag: string): number {
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed) || parsed < 1) {
    throw new Error(`Invalid ${flag} "${raw}": expected a positive integer`);
  }
  return parsed;
}

async function resolveRecordTarget(
  resolved: ResolvedBoardClient,
  dbOrRecordId: string,
  recordKeyOrId?: string,
  options?: { includeArchived?: boolean },
): Promise<CompanyRecordDetail> {
  if (recordKeyOrId !== undefined) {
    return resolved.client.records.get(dbOrRecordId, recordKeyOrId, options);
  }
  if (!UUID_RE.test(dbOrRecordId.trim())) {
    throw new Error(
      `Single-argument record lookup requires a record UUID; pass "<database-path> <record-key-or-id>" (received "${dbOrRecordId}").`,
    );
  }
  return resolved.client.records.get(dbOrRecordId.trim(), options);
}

export function registerBoardRecordCommands(program: Command): void {
  const recordsCmd = program
    .command("records")
    .description(
      "Manage Paperclip Record Databases and structured company records (not application SQL databases)",
    );

  registerRecordDatabaseSubcommands(recordsCmd);

  // --- pc records list / query ---
  addBoardClientOptions(
    recordsCmd
      .command("list")
      .alias("query")
      .description("List and filter records in a Record Database")
      .argument("<db-path-or-id>", "Database slash-path (e.g. aeo/search-queries) or UUID")
      .option(
        "--where <expr>",
        "Repeatable filter predicate (<field><op><value> with =, !=, >=, <=, >, <, ~=)",
        collectOption,
        [],
      )
      .option(
        "--sort <field>",
        "Repeatable sort clause (-volume for desc, volume for asc)",
        collectOption,
        [],
      )
      .option("--search <query>", "Full-text / title search query")
      .option("-n, --limit <n>", "Max records to return (1..200)", (v) => parsePositiveInt(v, "--limit"))
      .option("--cursor <cursor>", "Pagination cursor")
      .option("--include-body", "Include markdown document body in list results")
      .option("--include-archived", "Include archived records")
      .action(
        async (
          dbRef: string,
          opts: BoardCommonOptions & {
            where?: string[];
            sort?: string[];
            search?: string;
            limit?: number;
            cursor?: string;
            includeBody?: boolean;
            includeArchived?: boolean;
          },
        ) => {
          try {
            const resolved = resolveBoardClient(opts);
            const filters = parseRecordWhereClauses(opts.where);
            const sorts = parseRecordSortClauses(opts.sort);

            const res =
              filters.length > 0 || sorts.length > 0
                ? await resolved.client.records.query(dbRef, {
                    ...(opts.search !== undefined ? { search: opts.search } : {}),
                    filters,
                    sorts,
                    ...(opts.includeBody ? { includeBody: true } : {}),
                    ...(opts.includeArchived ? { includeArchived: true } : {}),
                    ...(opts.limit !== undefined ? { limit: opts.limit } : {}),
                    ...(opts.cursor !== undefined ? { cursor: opts.cursor } : {}),
                  })
                : await resolved.client.records.list(dbRef, {
                    ...(opts.search !== undefined ? { search: opts.search } : {}),
                    ...(opts.includeBody ? { includeBody: true } : {}),
                    ...(opts.includeArchived ? { includeArchived: true } : {}),
                    ...(opts.limit !== undefined ? { limit: opts.limit } : {}),
                    ...(opts.cursor !== undefined ? { cursor: opts.cursor } : {}),
                  });

            if (resolved.json) {
              console.log(JSON.stringify(res, null, 2));
              return;
            }
            if (resolved.quiet) {
              for (const r of res.records) {
                console.log(r.recordKey ?? r.id);
              }
              return;
            }
            formatRecordsQueryOutput(res);
          } catch (err) {
            handleBoardError(err, opts);
          }
        },
      ),
  );

  // --- pc records get ---
  addBoardClientOptions(
    recordsCmd
      .command("get")
      .alias("inspect")
      .description("Get a record by <database-path> <record-key-or-id> or single <record-uuid>")
      .argument("<db-or-record-id>", "Database slash-path (with 2nd arg) or record UUID")
      .argument("[record-key-or-id]", "Record key or UUID within the database")
      .option("--include-archived", "Include archived records")
      .action(
        async (
          dbOrRecordId: string,
          recordKeyOrId: string | undefined,
          opts: BoardCommonOptions & { includeArchived?: boolean },
        ) => {
          try {
            const resolved = resolveBoardClient(opts);
            const detail = await resolveRecordTarget(resolved, dbOrRecordId, recordKeyOrId, {
              includeArchived: Boolean(opts.includeArchived),
            });
            if (resolved.json) {
              console.log(JSON.stringify(detail, null, 2));
              return;
            }
            if (resolved.quiet) {
              console.log(detail.id);
              return;
            }
            formatRecordDetailOutput(detail);
          } catch (err) {
            handleBoardError(err, opts);
          }
        },
      ),
  );

  // --- pc records create ---
  addBoardClientOptions(
    recordsCmd
      .command("create")
      .description("Create a new record in a Record Database")
      .argument("<db-path-or-id>", "Database slash-path or UUID")
      .option("--title <title>", "Primary record title")
      .option("--key <record-key>", "Optional caller-defined unique recordKey")
      .option("--set <col=val>", "Repeatable property assignment", collectOption, [])
      .option("--props-json <json>", "JSON object of column properties")
      .option("--body <markdown>", "Inline markdown document body")
      .option("--body-file <path>", "Read markdown document body from file or '-' for stdin")
      .option("--external-ref <spec>", "External identity (<provider>:<type>:<id>[@<url>])")
      .option("--task <issue>", "Repeatable task ID or identifier (e.g. PAP-142) to link", collectOption, [])
      .action(
        async (
          dbRef: string,
          opts: BoardCommonOptions & {
            title?: string;
            key?: string;
            set?: string[];
            propsJson?: string;
            body?: string;
            bodyFile?: string;
            externalRef?: string;
            task?: string[];
          },
        ) => {
          try {
            const resolved = resolveBoardClient(opts);
            if (!opts.title || !opts.title.trim()) {
              throw new Error("--title <title> is required when creating a record");
            }
            const columns =
              opts.set && opts.set.length > 0
                ? (await resolved.client.records.databases.get(dbRef)).columns
                : undefined;
            const properties = buildRecordPropertiesFromFlags({
              setFlags: opts.set,
              propsJson: opts.propsJson,
              columns,
            });
            const body = readTextInput(opts.body, opts.bodyFile);
            const externalRef = opts.externalRef
              ? parseRecordExternalRefFlag(opts.externalRef)
              : undefined;

            const created = await resolved.client.records.create(dbRef, {
              title: opts.title.trim(),
              ...(Object.keys(properties).length > 0 ? { properties } : {}),
              ...(opts.key !== undefined ? { recordKey: opts.key } : {}),
              ...(body !== undefined ? { body } : {}),
              ...(externalRef ? { externalRef } : {}),
              ...(opts.task && opts.task.length > 0 ? { issueIds: opts.task } : {}),
            });

            if (resolved.json) {
              console.log(JSON.stringify(created, null, 2));
              return;
            }
            if (resolved.quiet) {
              console.log(created.recordKey ?? created.id);
              return;
            }
            console.log(
              `${pc.green("Created")} record ${pc.cyan(created.recordKey ?? created.id)}  ${pc.bold(created.title)}  ${pc.dim(`(v${created.generation})`)}`,
            );
          } catch (err) {
            handleBoardError(err, opts);
          }
        },
      ),
  );

  // --- pc records upsert ---
  addBoardClientOptions(
    recordsCmd
      .command("upsert")
      .description("Idempotently create or update a record by key, external ref, or natural key")
      .argument("<db-path-or-id>", "Database slash-path or UUID")
      .option("--id <uuid>", "Explicit record UUID to match")
      .option("--title <title>", "Primary record title")
      .option("--key <record-key>", "Explicit unique recordKey")
      .option("--set <col=val>", "Repeatable property assignment", collectOption, [])
      .option("--props-json <json>", "JSON object of column properties")
      .option("--body <markdown>", "Inline markdown document body")
      .option("--body-file <path>", "Read markdown document body from file or '-' for stdin")
      .option("--external-ref <spec>", "External identity (<provider>:<type>:<id>[@<url>])")
      .option("--task <issue>", "Repeatable task ID or identifier (e.g. PAP-142) to link", collectOption, [])
      .option(
        "--expected-generation <n>",
        "Optimistic concurrency Compare-And-Swap generation",
        (v) => parsePositiveInt(v, "--expected-generation"),
      )
      .action(
        async (
          dbRef: string,
          opts: BoardCommonOptions & {
            id?: string;
            title?: string;
            key?: string;
            set?: string[];
            propsJson?: string;
            body?: string;
            bodyFile?: string;
            externalRef?: string;
            task?: string[];
            expectedGeneration?: number;
          },
        ) => {
          try {
            const resolved = resolveBoardClient(opts);
            if (!opts.title || !opts.title.trim()) {
              throw new Error("--title <title> is required when upserting a record");
            }
            const columns =
              opts.set && opts.set.length > 0
                ? (await resolved.client.records.databases.get(dbRef)).columns
                : undefined;
            const properties = buildRecordPropertiesFromFlags({
              setFlags: opts.set,
              propsJson: opts.propsJson,
              columns,
            });
            const body = readTextInput(opts.body, opts.bodyFile);
            const externalRef = opts.externalRef
              ? parseRecordExternalRefFlag(opts.externalRef)
              : undefined;

            const res = await resolved.client.records.upsert(dbRef, {
              ...(opts.id ? { id: opts.id } : {}),
              title: opts.title.trim(),
              ...(Object.keys(properties).length > 0 ? { properties } : {}),
              ...(opts.key !== undefined ? { recordKey: opts.key } : {}),
              ...(body !== undefined ? { body } : {}),
              ...(externalRef ? { externalRef } : {}),
              ...(opts.task && opts.task.length > 0 ? { issueIds: opts.task } : {}),
              ...(opts.expectedGeneration !== undefined
                ? { expectedGeneration: opts.expectedGeneration }
                : {}),
            });

            if (resolved.json) {
              console.log(JSON.stringify(res, null, 2));
              return;
            }
            if (resolved.quiet) {
              console.log(res.record.recordKey ?? res.record.id);
              return;
            }
            const verb = res.created ? "Created" : "Updated";
            console.log(
              `${pc.green(verb)} record ${pc.cyan(res.record.recordKey ?? res.record.id)}  ${pc.bold(res.record.title)}  ${pc.dim(`(v${res.record.generation})`)}`,
            );
          } catch (err) {
            handleBoardError(err, opts);
          }
        },
      ),
  );

  // --- pc records update ---
  addBoardClientOptions(
    recordsCmd
      .command("update")
      .description("Update properties, title, markdown body, or archive state of a record")
      .argument("<db-or-record-id>", "Database slash-path (with 2nd arg) or record UUID")
      .argument("[record-key-or-id]", "Record key or UUID within the database")
      .option("--title <title>", "New record title")
      .option("--key <record-key>", "Update recordKey (pass '' to clear)")
      .option("--set <col=val>", "Repeatable property assignment", collectOption, [])
      .option("--props-json <json>", "JSON object of column properties")
      .option("--body <markdown>", "Inline markdown document body")
      .option("--body-file <path>", "Read markdown document body from file or '-' for stdin")
      .option("--external-ref <spec>", "External identity (<provider>:<type>:<id>[@<url>])")
      .option(
        "--expected-generation <n>",
        "Optimistic concurrency Compare-And-Swap generation",
        (v) => parsePositiveInt(v, "--expected-generation"),
      )
      .option("--archive", "Archive record")
      .option("--restore", "Restore archived record")
      .option("--unarchive", "Alias for --restore")
      .action(
        async (
          dbOrRecordId: string,
          recordKeyOrId: string | undefined,
          opts: BoardCommonOptions & {
            title?: string;
            key?: string;
            set?: string[];
            propsJson?: string;
            body?: string;
            bodyFile?: string;
            externalRef?: string;
            expectedGeneration?: number;
            archive?: boolean;
            restore?: boolean;
            unarchive?: boolean;
          },
        ) => {
          try {
            const resolved = resolveBoardClient(opts);
            const restore = Boolean(opts.restore || opts.unarchive);
            if (opts.archive && restore) {
              throw new Error("Cannot combine --archive and --restore");
            }

            const needsExistingLookup =
              recordKeyOrId !== undefined || Boolean(opts.set && opts.set.length > 0);
            let recordId = dbOrRecordId.trim();
            let databaseRef: string | undefined =
              recordKeyOrId !== undefined ? dbOrRecordId : undefined;

            if (needsExistingLookup) {
              const target = await resolveRecordTarget(resolved, dbOrRecordId, recordKeyOrId, {
                includeArchived: restore,
              });
              recordId = target.id;
              databaseRef = databaseRef ?? target.databaseId;
            } else if (!UUID_RE.test(recordId)) {
              throw new Error(
                `Single-argument record update requires a record UUID; pass "<database-path> <record-key-or-id>" (received "${dbOrRecordId}").`,
              );
            }

            const columns =
              opts.set && opts.set.length > 0 && databaseRef
                ? (await resolved.client.records.databases.get(databaseRef)).columns
                : undefined;
            const hasPropsFlags =
              (opts.set && opts.set.length > 0) || opts.propsJson !== undefined;
            const properties = hasPropsFlags
              ? buildRecordPropertiesFromFlags({
                  setFlags: opts.set,
                  propsJson: opts.propsJson,
                  columns,
                })
              : undefined;
            const body = readTextInput(opts.body, opts.bodyFile);
            const externalRef = opts.externalRef
              ? parseRecordExternalRefFlag(opts.externalRef)
              : undefined;

            const updated = await resolved.client.records.update(recordId, {
              ...(opts.title !== undefined ? { title: opts.title } : {}),
              ...(opts.key !== undefined
                ? { recordKey: opts.key.trim() === "" ? null : opts.key.trim() }
                : {}),
              ...(properties !== undefined ? { properties } : {}),
              ...(body !== undefined ? { body } : {}),
              ...(externalRef ? { externalRef } : {}),
              ...(opts.archive ? { archived: true } : restore ? { archived: false } : {}),
              ...(opts.expectedGeneration !== undefined
                ? { expectedGeneration: opts.expectedGeneration }
                : {}),
            });

            if (resolved.json) {
              console.log(JSON.stringify(updated, null, 2));
              return;
            }
            if (resolved.quiet) {
              console.log(updated.recordKey ?? updated.id);
              return;
            }
            console.log(
              `${pc.green("Updated")} record ${pc.cyan(updated.recordKey ?? updated.id)}  ${pc.bold(updated.title)}  ${pc.dim(`(v${updated.generation})`)}`,
            );
          } catch (err) {
            handleBoardError(err, opts);
          }
        },
      ),
  );

  // --- pc records link & unlink ---
  const configureLinkSubcommand = (mode: "link" | "unlink") => {
    const cmd = recordsCmd
      .command(mode)
      .description(
        mode === "link"
          ? "Link a record to Paperclip tasks (--task) and/or related records (--relation)"
          : "Unlink a record from Paperclip tasks (--task) and/or related records (--relation)",
      )
      .argument("<db-or-record-id>", "Database slash-path (with 2nd arg) or record UUID")
      .argument("[record-key-or-id]", "Record key or UUID within the database")
      .option("--task <issue>", "Repeatable task ID or identifier (e.g. PAP-142)", collectOption, [])
      .option(
        "--relation <col=targets>",
        "Repeatable relation target(s) (<column>=<target1,target2>)",
        collectOption,
        [],
      )
      .option(
        "--expected-generation <n>",
        "Optimistic concurrency generation for relation changes",
        (v) => parsePositiveInt(v, "--expected-generation"),
      );

    if (mode === "link") {
      cmd
        .option("--relationship <kind>", "Task link relationship (related, work, origin, output)")
        .option("--note <text>", "Optional note on the task link");
    }

    addBoardClientOptions(
      cmd.action(
        async (
          dbOrRecordId: string,
          recordKeyOrId: string | undefined,
          opts: BoardCommonOptions & {
            task?: string[];
            relation?: string[];
            relationship?: string;
            note?: string;
            expectedGeneration?: number;
          },
        ) => {
          try {
            const resolved = resolveBoardClient(opts);
            const tasks = opts.task ?? [];
            const relSpecs = (opts.relation ?? []).map(parseRecordRelationFlag);
            if (tasks.length === 0 && relSpecs.length === 0) {
              throw new Error(
                `Specify at least one --task <issue> or --relation <column=target1,target2> to ${mode}.`,
              );
            }
            if (
              opts.relationship &&
              !(RECORD_ISSUE_LINK_RELATIONSHIPS as readonly string[]).includes(opts.relationship)
            ) {
              throw new Error(
                `Invalid --relationship "${opts.relationship}" (expected one of: ${RECORD_ISSUE_LINK_RELATIONSHIPS.join(", ")})`,
              );
            }

            let recordId: string;
            if (recordKeyOrId !== undefined) {
              recordId = (await resolved.client.records.get(dbOrRecordId, recordKeyOrId)).id;
            } else {
              if (!UUID_RE.test(dbOrRecordId.trim())) {
                throw new Error(
                  `Single-argument record ${mode} requires a record UUID; pass "<database-path> <record-key-or-id>" (received "${dbOrRecordId}").`,
                );
              }
              recordId = dbOrRecordId.trim();
            }

            let latestDetail: CompanyRecordDetail | null = null;
            let expectedGen = opts.expectedGeneration;

            for (const rel of relSpecs) {
              const payload = {
                column: rel.column,
                targetRecords: rel.targetRecords,
                ...(expectedGen !== undefined ? { expectedGeneration: expectedGen } : {}),
              };
              latestDetail =
                mode === "link"
                  ? await resolved.client.records.linkRelations(recordId, payload)
                  : await resolved.client.records.unlinkRelations(recordId, payload);
              if (expectedGen !== undefined) {
                expectedGen = latestDetail.generation;
              }
            }

            for (const issueRef of tasks) {
              latestDetail =
                mode === "link"
                  ? await resolved.client.records.linkTask(recordId, {
                      issueId: issueRef,
                      ...(opts.relationship
                        ? { relationship: opts.relationship as RecordIssueLinkRelationship }
                        : {}),
                      ...(opts.note !== undefined ? { note: opts.note } : {}),
                    })
                  : await resolved.client.records.unlinkTask(recordId, issueRef);
            }

            const finalDetail = latestDetail ?? (await resolved.client.records.get(recordId));
            if (resolved.json) {
              console.log(JSON.stringify(finalDetail, null, 2));
              return;
            }
            if (resolved.quiet) {
              console.log(finalDetail.id);
              return;
            }
            const verb = mode === "link" ? "Linked" : "Unlinked";
            console.log(
              `${pc.green(verb)} on record ${pc.cyan(finalDetail.recordKey ?? finalDetail.id)}  ${pc.bold(finalDetail.title)}`,
            );
          } catch (err) {
            handleBoardError(err, opts);
          }
        },
      ),
    );
  };

  configureLinkSubcommand("link");
  configureLinkSubcommand("unlink");

  // --- pc records upload ---
  addBoardClientOptions(
    recordsCmd
      .command("upload")
      .description("Upload a file, image, or video attachment to a record column or markdown page")
      .argument("<db-or-record-id>", "Database slash-path (with 3 args) or record UUID")
      .argument("<record-or-file>", "Record key/UUID (with 3 args) or local file path (with 2 args)")
      .argument("[file-path]", "Local file path when specifying <database-path> <record-key-or-id>")
      .option("--column <col>", "Optional 'files' column key or UUID (omit for inline document attachment)")
      .option("--content-type <mime>", "Explicit MIME content type override")
      .option(
        "--expected-generation <n>",
        "Optimistic concurrency Compare-And-Swap generation",
        (v) => parsePositiveInt(v, "--expected-generation"),
      )
      .action(
        async (
          dbOrRecordId: string,
          recordOrFile: string,
          thirdArgFilePath: string | undefined,
          opts: BoardCommonOptions & {
            column?: string;
            contentType?: string;
            expectedGeneration?: number;
          },
        ) => {
          try {
            const resolved = resolveBoardClient(opts);
            let recordId: string;
            let filePath: string;
            if (thirdArgFilePath !== undefined) {
              recordId = (await resolveRecordTarget(resolved, dbOrRecordId, recordOrFile)).id;
              filePath = thirdArgFilePath;
            } else {
              if (!UUID_RE.test(dbOrRecordId.trim())) {
                throw new Error(
                  `Two-argument upload requires a record UUID; pass "<database-path> <record-key-or-id> <file-path>" (received "${dbOrRecordId}").`,
                );
              }
              recordId = dbOrRecordId.trim();
              filePath = recordOrFile;
            }
            const buf = readFileSync(filePath);
            const filename = basename(filePath) || "attachment";
            const ext = extname(filename).toLowerCase();
            const inferredMimeByExt: Record<string, string> = {
              ".png": "image/png",
              ".jpg": "image/jpeg",
              ".jpeg": "image/jpeg",
              ".webp": "image/webp",
              ".gif": "image/gif",
              ".svg": "image/svg+xml",
              ".mp4": "video/mp4",
              ".webm": "video/webm",
              ".mov": "video/quicktime",
              ".m4v": "video/x-m4v",
              ".mp3": "audio/mpeg",
              ".wav": "audio/wav",
              ".ogg": "audio/ogg",
              ".pdf": "application/pdf",
              ".txt": "text/plain",
              ".md": "text/markdown",
              ".csv": "text/csv",
              ".json": "application/json",
              ".zip": "application/zip",
              ".docx":
                "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
              ".xlsx":
                "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
              ".pptx":
                "application/vnd.openxmlformats-officedocument.presentationml.presentation",
            };
            const contentType =
              opts.contentType?.trim() ||
              inferredMimeByExt[ext] ||
              "application/octet-stream";

            const res = await resolved.client.records.uploadAttachment(recordId, buf, {
              filename,
              contentType,
              ...(opts.column ? { column: opts.column } : {}),
              ...(opts.expectedGeneration !== undefined
                ? { expectedGeneration: opts.expectedGeneration }
                : {}),
            });

            if (resolved.json) {
              console.log(JSON.stringify(res, null, 2));
              return;
            }
            if (resolved.quiet) {
              console.log(res.attachment.assetId);
              return;
            }
            console.log(
              `${pc.green("Uploaded")} ${pc.bold(res.attachment.filename)} -> ${pc.cyan(res.attachment.contentPath)}  ${pc.dim(`(assetId=${res.attachment.assetId})`)}`,
            );
          } catch (err) {
            handleBoardError(err, opts);
          }
        },
      ),
  );

  // --- pc records remove-attachment ---
  addBoardClientOptions(
    recordsCmd
      .command("remove-attachment")
      .description("Remove an uploaded file/media asset from a record column or markdown page")
      .argument("<db-or-record-id>", "Database slash-path (with 3 args) or record UUID")
      .argument("<record-or-asset-id>", "Record key/UUID (with 3 args) or asset UUID (with 2 args)")
      .argument("[asset-id]", "Asset UUID when specifying <database-path> <record-key-or-id>")
      .option("--column <col>", "Optional 'files' column key or UUID to remove from")
      .option(
        "--expected-generation <n>",
        "Optimistic concurrency Compare-And-Swap generation",
        (v) => parsePositiveInt(v, "--expected-generation"),
      )
      .action(
        async (
          dbOrRecordId: string,
          recordOrAssetId: string,
          thirdArgAssetId: string | undefined,
          opts: BoardCommonOptions & {
            column?: string;
            expectedGeneration?: number;
          },
        ) => {
          try {
            const resolved = resolveBoardClient(opts);
            let recordId: string;
            let assetId: string;
            if (thirdArgAssetId !== undefined) {
              recordId = (await resolveRecordTarget(resolved, dbOrRecordId, recordOrAssetId)).id;
              assetId = thirdArgAssetId.trim();
            } else {
              if (!UUID_RE.test(dbOrRecordId.trim())) {
                throw new Error(
                  `Two-argument remove-attachment requires a record UUID; pass "<database-path> <record-key-or-id> <asset-id>" (received "${dbOrRecordId}").`,
                );
              }
              recordId = dbOrRecordId.trim();
              assetId = recordOrAssetId.trim();
            }
            const updated = await resolved.client.records.removeAttachment(recordId, assetId, {
              ...(opts.column ? { column: opts.column } : {}),
              ...(opts.expectedGeneration !== undefined
                ? { expectedGeneration: opts.expectedGeneration }
                : {}),
            });
            if (resolved.json) {
              console.log(JSON.stringify(updated, null, 2));
              return;
            }
            if (resolved.quiet) {
              console.log(updated.id);
              return;
            }
            console.log(
              `${pc.green("Removed")} attachment ${pc.cyan(assetId)} from ${pc.bold(updated.title)}  ${pc.dim(`(v${updated.generation})`)}`,
            );
          } catch (err) {
            handleBoardError(err, opts);
          }
        },
      ),
  );

  // --- pc records for-task ---
  addBoardClientOptions(
    recordsCmd
      .command("for-task")
      .description("List records linked to a Paperclip task (issue)")
      .argument("<issue-id-or-identifier>", "Task identifier (e.g. PAP-142) or UUID")
      .action(async (issueRef: string, opts: BoardCommonOptions) => {
        try {
          const resolved = resolveBoardClient(opts);
          const linked = await resolved.client.records.listForTask(issueRef);
          if (resolved.json) {
            console.log(JSON.stringify({ records: linked }, null, 2));
            return;
          }
          if (resolved.quiet) {
            for (const item of linked) {
              console.log(item.record.id);
            }
            return;
          }
          if (linked.length === 0) {
            console.log(pc.dim(`(no records linked to ${issueRef})`));
            return;
          }
          for (const item of linked) {
            const key = item.record.recordKey ?? item.record.id.slice(0, 8);
            console.log(
              `  ${pc.cyan(`${item.database.path}:${key}`)} (${item.relationship})  ${pc.bold(item.record.title)}`,
            );
          }
        } catch (err) {
          handleBoardError(err, opts);
        }
      }),
  );
}
