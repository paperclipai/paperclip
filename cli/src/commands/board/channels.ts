import pc from "picocolors";
import type { Command } from "commander";
import { parseDurationMs, type ChannelPage, type ChannelView, type ThreadDetailView } from "@paperclipai/shared/sdk";
import { channelsCommand } from "../channels.js";
import {
  addBoardClientOptions,
  collectOption,
  handleBoardError,
  isPcBinary,
  isScriptOutput,
  parseJsonArg,
  parseKeyValuePairs,
  parseLabelsList,
  readTextInput,
  resolveBoardClient,
  splitCsvValues,
  type BoardCommonOptions,
} from "./client.js";

interface ChannelsListOptions extends BoardCommonOptions {
  prefix?: string;
  boardChannels?: boolean;
}

interface ChannelCreateOptions extends BoardCommonOptions {
  private?: boolean;
  project?: string;
  description?: string;
}

interface PostOptions extends BoardCommonOptions {
  title?: string;
  file?: string;
  attach?: string[];
  label?: string[];
  schema?: string;
  data?: string;
  board?: boolean;
  idempotencyKey?: string;
}

interface ReplyOptions extends BoardCommonOptions {
  file?: string;
  attach?: string[];
  label?: string[];
  schema?: string;
  data?: string;
  after?: string;
  internal?: boolean;
  idempotencyKey?: string;
}

interface ReadOptions extends BoardCommonOptions {
  label?: string[];
  status?: string[];
  after?: string;
  limit?: number;
}

interface LabelOptions extends BoardCommonOptions {
  set?: string[];
  unset?: string[];
  if?: string[];
  ifUnset?: string[];
}

export function shouldRouteToBoardChannels(opts: ChannelsListOptions, prefixArg?: string): boolean {
  if (isPcBinary()) return true;
  if (opts.boardChannels) return true;
  if (prefixArg !== undefined) return true;
  if (opts.prefix !== undefined) return true;
  if (opts.company !== undefined) return true;
  if (opts.companyId !== undefined) return true;
  if (opts.apiBase !== undefined) return true;
  if (opts.as !== undefined) return true;
  return false;
}

function tryParseJsonObject(raw: string): Record<string, unknown> | null {
  const trimmed = raw.trim();
  if (!trimmed.startsWith("{")) return null;
  try {
    const parsed = JSON.parse(trimmed) as unknown;
    if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
    return null;
  } catch {
    return null;
  }
}

function resolveTextAndSchema(input: {
  textParts: string[];
  file?: string;
  schemaRef?: string;
  dataJson?: string;
}): {
  text: string | undefined;
  schema: { ref: string; data: Record<string, unknown> } | undefined;
} {
  const fileText = input.file !== undefined ? readTextInput(undefined, input.file) : undefined;

  if (!input.schemaRef) {
    const inline = input.textParts.length > 0 ? input.textParts.join(" ") : undefined;
    return {
      text: fileText ?? inline,
      schema: undefined,
    };
  }

  let data: Record<string, unknown> | null = null;
  let prose: string | undefined = fileText;

  if (input.dataJson !== undefined) {
    const parsed = parseJsonArg(input.dataJson, "--data");
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      throw new Error("--data must be a JSON object");
    }
    data = parsed as Record<string, unknown>;
    if (prose === undefined && input.textParts.length > 0) {
      prose = input.textParts.join(" ");
    }
  } else if (input.textParts.length > 0) {
    const last = input.textParts[input.textParts.length - 1]!;
    const parsedLast = tryParseJsonObject(last);
    if (parsedLast) {
      data = parsedLast;
      const before = input.textParts.slice(0, -1).join(" ").trim();
      if (prose === undefined && before) {
        prose = before;
      }
    }
  }

  if (!data && fileText !== undefined) {
    const parsedFile = tryParseJsonObject(fileText);
    if (parsedFile) {
      data = parsedFile;
      prose = input.textParts.length > 0 ? input.textParts.join(" ") : undefined;
    }
  }

  if (!data) {
    throw new Error(
      `--schema ${input.schemaRef} requires a JSON object payload via --data '<json>', positional JSON argument, or --file <path|->`,
    );
  }

  return {
    text: prose,
    schema: { ref: input.schemaRef, data },
  };
}

function formatChannelList(channels: ChannelView[]): void {
  if (channels.length === 0) {
    console.log(pc.dim("(no channels)"));
    return;
  }

  const groups = new Map<string, ChannelView[]>();
  for (const ch of channels) {
    const slashIdx = ch.path.indexOf("/");
    const group = slashIdx === -1 ? "" : `${ch.path.slice(0, slashIdx)}/`;
    const list = groups.get(group) ?? [];
    list.push(ch);
    groups.set(group, list);
  }

  for (const [group, items] of groups.entries()) {
    if (group) {
      console.log(pc.bold(group));
    }
    for (const ch of items) {
      const vis = ch.visibility === "private" ? pc.yellow(" [private]") : "";
      const counts = pc.dim(`(${ch.threadCount} threads, ${ch.readyTaskCount} ready)`);
      const desc = ch.description ? pc.dim(` — ${ch.description}`) : "";
      console.log(`  #${ch.path}${vis}  ${counts}${desc}`);
    }
  }
}

function formatLabelsInline(
  kvLabels: Record<string, string> | undefined,
  tagLabels: string[] | undefined,
): string {
  const parts: string[] = [];
  const seenTags = new Set<string>();
  for (const tag of tagLabels ?? []) {
    if (!seenTags.has(tag)) {
      seenTags.add(tag);
      parts.push(`#${tag}`);
    }
  }
  for (const [k, v] of Object.entries(kvLabels ?? {})) {
    if (v === "") {
      if (!seenTags.has(k)) {
        seenTags.add(k);
        parts.push(`#${k}`);
      }
    } else {
      parts.push(`${k}=${v}`);
    }
  }
  return parts.length > 0 ? pc.dim(` [${parts.join(" ")}]`) : "";
}

function formatReadPage(page: ChannelPage, opts: { quiet?: boolean }): void {
  console.log(pc.bold(`#${page.channel}`) + pc.dim(` (${page.items.length} items)`));
  if (page.items.length === 0) {
    console.log(pc.dim("  (empty)"));
  } else {
    for (const item of page.items) {
      // Omit [backlog] on passive channel posts so discussions read naturally
      const statusBadge = item.isPassivePost ? "" : ` [${item.status}]`;
      const actor = item.actorProfile
        ? `@${item.actorProfile}`
        : item.assigneeAgentId
          ? `agent:${item.assigneeAgentId.slice(0, 8)}`
          : "board";
      const replies = item.replyCount > 0 ? `, ${item.replyCount} replies` : "";
      const labels = formatLabelsInline(item.kvLabels, item.tagLabels);
      console.log(
        `  ${pc.cyan(item.identifier)}${statusBadge}  ${item.title}  ${pc.dim(`(#${item.channel ?? "board"}, ${actor}${replies})`)}${labels}`,
      );
    }
  }
  if (process.stdout.isTTY && !opts.quiet) {
    console.log(pc.dim(`cursor: ${page.cursor}  (use --after ${page.cursor} for newer updates)`));
  }
}

function formatThreadDetail(detail: ThreadDetailView, opts: { quiet?: boolean }): void {
  const { issue } = detail;
  const statusBadge = issue.isPassivePost ? "" : ` [${issue.status}]`;
  const chBadge = issue.channel ? `  #${issue.channel}` : "";
  console.log(`${pc.cyan(pc.bold(issue.identifier))}${statusBadge}${pc.dim(chBadge)}  ${pc.bold(issue.title)}`);
  const labels = formatLabelsInline(issue.kvLabels, issue.tagLabels);
  if (labels) {
    console.log(`  labels:${labels}`);
  }
  if (issue.resultSchemaRef) {
    console.log(pc.dim(`  resultSchema: ${issue.resultSchemaRef}`));
  }
  if (issue.description) {
    console.log("");
    console.log(issue.description);
  }
  const blocks = issue.blocks ?? [];
  if (blocks.length > 0) {
    for (const block of blocks) {
      console.log(pc.dim(`  [${block.schema}@${block.version}] `) + JSON.stringify(block.data));
    }
  }
  const comments = detail.comments ?? [];
  if (comments.length > 0) {
    console.log("");
    console.log(pc.bold(`Replies (${comments.length}):`));
    for (const comment of comments) {
      const who = comment.actorProfile ?? comment.authorType;
      const internal = comment.internal ? pc.yellow(" [internal]") : "";
      console.log(`  ${pc.dim(comment.id)} ${pc.cyan(who)}${internal}: ${comment.body}`);
      for (const block of comment.blocks ?? []) {
        console.log(pc.dim(`    [${block.schema}@${block.version}] `) + JSON.stringify(block.data));
      }
    }
  }
  const interactions = detail.interactions ?? [];
  if (interactions.length > 0) {
    console.log("");
    console.log(pc.bold(`Interactions (${interactions.length}):`));
    for (const ix of interactions) {
      const outcome = ix.answer ?? ix.note;
      const suffix = outcome ? pc.green(` -> ${outcome}`) : "";
      console.log(`  ${pc.dim(ix.id)} [${ix.status}] ${ix.kind}: ${ix.prompt}${suffix}`);
    }
  }
  if (process.stdout.isTTY && !opts.quiet) {
    console.log(pc.dim(`cursor: ${detail.cursor}  (use --after ${detail.cursor} for newer updates)`));
  }
}

async function executeChannelsList(
  prefixArg: string | undefined,
  cmdOpts: ChannelsListOptions,
  forceBoard: boolean,
): Promise<void> {
  try {
    if (!forceBoard && !shouldRouteToBoardChannels(cmdOpts, prefixArg)) {
      await channelsCommand({ json: cmdOpts.json });
      return;
    }
    const resolved = resolveBoardClient(cmdOpts);
    const effectivePrefix = cmdOpts.prefix ?? prefixArg;
    const list = await resolved.client.channels.list(effectivePrefix);
    if (resolved.json) {
      console.log(JSON.stringify(list, null, 2));
      return;
    }
    formatChannelList(list);
  } catch (err) {
    handleBoardError(err, cmdOpts);
  }
}

function configureChannelsSubtree(cmd: Command, opts: { forceBoard: boolean }): void {
  addBoardClientOptions(
    cmd
      .description(
        opts.forceBoard
          ? "List board channels"
          : "Show release channels (paperclipai) or board channels (pc / --board-channels / --prefix)",
      )
      .argument("[prefix]", "Optional channel path prefix (e.g. build/)")
      .option("--prefix <path>", "Filter board channels by path prefix (e.g. build/)")
      .option("--board-channels", "Force listing board channels instead of release channels")
      .action(async (prefixArg: string | undefined, cmdOpts: ChannelsListOptions) => {
        await executeChannelsList(prefixArg, cmdOpts, opts.forceBoard);
      }),
  );

  addBoardClientOptions(
    cmd
      .command("list")
      .description("List board channels")
      .argument("[prefix]", "Optional channel path prefix (e.g. build/)")
      .option("--prefix <path>", "Filter board channels by path prefix (e.g. build/)")
      .action(async (prefixArg: string | undefined, listOpts: ChannelsListOptions) => {
        await executeChannelsList(prefixArg, listOpts, true);
      }),
  );

  addBoardClientOptions(
    cmd
      .command("create")
      .description("Create a board channel")
      .argument("<path>", "Channel path (e.g. build/auth)")
      .option("--private", "Create a private channel")
      .option("--project <id-or-slug>", "Default project ID or slug for this channel")
      .option("--description <text>", "Channel description")
      .action(async (channelPath: string, createOpts: ChannelCreateOptions) => {
        try {
          const resolved = resolveBoardClient(createOpts);
          const created = await resolved.client.channels.create(channelPath, {
            ...(createOpts.private ? { visibility: "private" as const } : {}),
            ...(createOpts.project ? { defaultProjectId: createOpts.project } : {}),
            ...(createOpts.description !== undefined ? { description: createOpts.description } : {}),
          });
          if (resolved.json) {
            console.log(JSON.stringify(created, null, 2));
            return;
          }
          if (isScriptOutput(resolved)) {
            console.log(created.path);
            return;
          }
          console.log(pc.green(`Channel #${created.path} (${created.visibility}) ready.`));
        } catch (err) {
          handleBoardError(err, createOpts);
        }
      }),
  );

  addBoardClientOptions(
    cmd
      .command("update")
      .alias("config")
      .description("Update channel description, default project, archive state, or queue/managed-pool config")
      .argument("<path>", "Channel path (e.g. build/auth)")
      .option("--description <text>", "Channel description")
      .option("--project <id-or-slug>", "Default project ID or slug")
      .option("--clear-project", "Clear default project")
      .option("--archive", "Archive channel")
      .option("--unarchive", "Unarchive channel")
      .option("--lease <dur>", "Default lease duration (e.g. 5m)")
      .option("--max-lease <dur>", "Maximum lease duration (e.g. 1h)")
      .option("--max-attempts <n>", "Max claim attempts before poison-pill block", (v) => Number.parseInt(v, 10))
      .option("--ordering <mode>", "Queue ordering (priority_fifo or strict_fifo)")
      .option("--managed-pool <agent>", "Bind a managed Paperclip agent to auto-drain this channel")
      .option("--max-concurrency <n>", "Max concurrent tasks for --managed-pool (default: 1)", (v) => Number.parseInt(v, 10))
      .option("--clear-managed-pool", "Remove managed pool binding from this channel")
      .action(
        async (
          channelPath: string,
          updateOpts: BoardCommonOptions & {
            description?: string;
            project?: string;
            clearProject?: boolean;
            archive?: boolean;
            unarchive?: boolean;
            lease?: string;
            maxLease?: string;
            maxAttempts?: number;
            ordering?: string;
            managedPool?: string;
            maxConcurrency?: number;
            clearManagedPool?: boolean;
          },
        ) => {
          try {
            const resolved = resolveBoardClient(updateOpts);
            const queueConfig: Record<string, unknown> = {};
            if (updateOpts.lease) {
              queueConfig.defaultLeaseSec = Math.max(
                30,
                Math.round(parseDurationMs(updateOpts.lease) / 1000),
              );
            }
            if (updateOpts.maxLease) {
              queueConfig.maxLeaseSec = Math.max(
                30,
                Math.round(parseDurationMs(updateOpts.maxLease) / 1000),
              );
            }
            if (updateOpts.maxAttempts !== undefined && Number.isFinite(updateOpts.maxAttempts)) {
              queueConfig.maxClaimAttempts = updateOpts.maxAttempts;
            }
            if (updateOpts.ordering) {
              if (updateOpts.ordering !== "priority_fifo" && updateOpts.ordering !== "strict_fifo") {
                throw new Error('Invalid --ordering: expected "priority_fifo" or "strict_fifo"');
              }
              queueConfig.ordering = updateOpts.ordering;
            }

            const updated = await resolved.client.channels.update(channelPath, {
              ...(updateOpts.description !== undefined
                ? { description: updateOpts.description }
                : {}),
              ...(updateOpts.clearProject
                ? { defaultProjectId: null }
                : updateOpts.project
                  ? { defaultProjectId: updateOpts.project }
                  : {}),
              ...(updateOpts.archive
                ? { archived: true }
                : updateOpts.unarchive
                  ? { archived: false }
                  : {}),
              ...(Object.keys(queueConfig).length > 0 ? { queueConfig } : {}),
              ...(updateOpts.clearManagedPool
                ? { managedPool: null }
                : updateOpts.managedPool
                  ? {
                      managedPool: {
                        agent: updateOpts.managedPool,
                        maxConcurrency: updateOpts.maxConcurrency ?? 1,
                      },
                    }
                  : {}),
            });

            if (resolved.json) {
              console.log(JSON.stringify(updated, null, 2));
              return;
            }
            if (isScriptOutput(resolved)) {
              console.log(updated.path);
              return;
            }
            console.log(pc.green(`Updated channel #${updated.path}.`));
          } catch (err) {
            handleBoardError(err, updateOpts);
          }
        },
      ),
  );

  const membersCmd = cmd
    .command("members")
    .description("Manage access members on a channel (e.g. --private channels)");

  addBoardClientOptions(
    membersCmd
      .command("list")
      .description("List explicit access members on a channel")
      .argument("<path>", "Channel path")
      .action(async (channelPath: string, listOpts: BoardCommonOptions) => {
        try {
          const resolved = resolveBoardClient(listOpts);
          const members = await resolved.client.channels.members.list(channelPath);
          if (resolved.json) {
            console.log(JSON.stringify({ items: members }, null, 2));
            return;
          }
          if (members.length === 0) {
            console.log(pc.dim(`No explicit members on #${channelPath}.`));
            return;
          }
          for (const m of members) {
            const label = m.displayName ? `${m.displayName} (${m.subjectId})` : m.subjectId;
            console.log(`  [${m.subjectType}] ${label}`);
          }
        } catch (err) {
          handleBoardError(err, listOpts);
        }
      }),
  );

  addBoardClientOptions(
    membersCmd
      .command("add")
      .description("Grant an agent or user access to a private channel")
      .argument("<path>", "Channel path")
      .argument("<target>", "Agent (@name, slug, or UUID) or user ID (with --user)")
      .option("--user", "Treat <target> as a user ID instead of an agent")
      .action(
        async (
          channelPath: string,
          target: string,
          addOpts: BoardCommonOptions & { user?: boolean },
        ) => {
          try {
            const resolved = resolveBoardClient(addOpts);
            const added = await resolved.client.channels.members.add(
              channelPath,
              addOpts.user ? { userId: target } : { agent: target },
            );
            if (resolved.json) {
              console.log(JSON.stringify(added, null, 2));
              return;
            }
            console.log(
              pc.green(`Added ${added.subjectType} ${added.displayName ?? added.subjectId} to #${channelPath}.`),
            );
          } catch (err) {
            handleBoardError(err, addOpts);
          }
        },
      ),
  );

  addBoardClientOptions(
    membersCmd
      .command("remove")
      .description("Revoke an agent or user's access to a private channel")
      .argument("<path>", "Channel path")
      .argument("<target>", "Agent (@name, slug, or UUID) or user ID (with --user)")
      .option("--user", "Treat <target> as a user ID instead of an agent")
      .action(
        async (
          channelPath: string,
          target: string,
          rmOpts: BoardCommonOptions & { user?: boolean },
        ) => {
          try {
            const resolved = resolveBoardClient(rmOpts);
            const res = await resolved.client.channels.members.remove(
              channelPath,
              rmOpts.user ? { userId: target } : { agent: target },
            );
            if (resolved.json) {
              console.log(JSON.stringify(res, null, 2));
              return;
            }
            console.log(
              res.removed
                ? pc.yellow(`Removed ${target} from #${channelPath}.`)
                : pc.dim(`${target} was not a member of #${channelPath}.`),
            );
          } catch (err) {
            handleBoardError(err, rmOpts);
          }
        },
      ),
  );
}

export function registerBoardChannelCommands(program: Command): void {
  const existingChannels = program.commands.find((c) => c.name() === "channels");
  if (existingChannels) {
    throw new Error("Unexpected duplicate 'channels' command before board channel registration");
  }
  const channelsCmd = program.command("channels");
  configureChannelsSubtree(channelsCmd, { forceBoard: false });

  const board = program.commands.find((c) => c.name() === "board") ?? program.command("board").description("User operations");
  const boardChannelsCmd = board.command("channels");
  configureChannelsSubtree(boardChannelsCmd, { forceBoard: true });

  addBoardClientOptions(
    program
      .command("post")
      .description("Post a passive note or structured message to a channel")
      .argument("<channel>", "Channel path (e.g. deploys/prod)")
      .argument("[text...]", "Post text (or JSON block when --schema is used)")
      .option("--title <text>", "Explicit title")
      .option("--file <path>", "Read message body (or schema JSON) from file or '-' for stdin")
      .option("--attach <file>", "Attach file(s) to the created post", collectOption, [])
      .option("--label <k=v>", "Set label(s) (repeatable)", collectOption, [])
      .option("--schema <ref>", "Attach a validated schema block (<name>@<version>)")
      .option("--data <json>", "JSON object data for --schema")
      .option("--board", "Also surface this post on the main Tasks board (scope=board)")
      .option("--idempotency-key <key>", "Idempotency key for safe retries")
      .action(async (channel: string, textParts: string[], opts: PostOptions) => {
        try {
          const resolved = resolveBoardClient(opts);
          const { text, schema } = resolveTextAndSchema({
            textParts,
            file: opts.file,
            schemaRef: opts.schema,
            dataJson: opts.data,
          });
          if ((!text || !text.trim()) && !schema && !opts.title?.trim()) {
            throw new Error("Post requires message text, --title, --file, or --schema payload.");
          }
          const { kvLabels, tagLabels } = parseLabelsList(opts.label);
          const created = await resolved.client.post(channel, {
            ...(opts.title !== undefined ? { title: opts.title } : {}),
            ...(text !== undefined ? { text } : {}),
            ...(Object.keys(kvLabels).length > 0 ? { labels: kvLabels } : {}),
            ...(tagLabels.length > 0 ? { tagLabels } : {}),
            ...(schema ? { schema } : {}),
            ...(opts.board ? { board: true } : {}),
            ...(opts.idempotencyKey ? { idempotencyKey: opts.idempotencyKey } : {}),
          });

          if (opts.attach && opts.attach.length > 0) {
            await resolved.uploadIssueAttachments(created.companyId, created.id, opts.attach);
          }

          if (resolved.json) {
            console.log(JSON.stringify(created, null, 2));
            return;
          }
          if (isScriptOutput(resolved)) {
            console.log(created.identifier);
            return;
          }
          console.log(
            `${pc.cyan(created.identifier)}  #${created.channel ?? channel}  ${created.title}  ${pc.dim(`(${created.cursor})`)}`,
          );
        } catch (err) {
          handleBoardError(err, opts);
        }
      }),
  );

  addBoardClientOptions(
    program
      .command("reply")
      .description("Reply to an existing thread or task")
      .argument("<id>", "Issue identifier (e.g. PAP-142) or UUID")
      .argument("[text...]", "Reply text (or JSON block when --schema is used)")
      .option("--file <path>", "Read reply body (or schema JSON) from file or '-' for stdin")
      .option("--attach <file>", "Attach file(s) to the thread", collectOption, [])
      .option("--label <k=v>", "Set comment kv-label(s) (repeatable)", collectOption, [])
      .option("--schema <ref>", "Attach a validated schema block (<name>@<version>)")
      .option("--data <json>", "JSON object data for --schema")
      .option("--after <commentId>", "Optimistic guard: fail with 409 newer_message if newer comments exist")
      .option("--internal", "Mark reply as internal")
      .option("--idempotency-key <key>", "Idempotency key for safe retries")
      .action(async (id: string, textParts: string[], opts: ReplyOptions) => {
        try {
          const resolved = resolveBoardClient(opts);
          const { text, schema } = resolveTextAndSchema({
            textParts,
            file: opts.file,
            schemaRef: opts.schema,
            dataJson: opts.data,
          });
          if ((!text || !text.trim()) && !schema) {
            throw new Error("Reply requires message text, --file, or --schema payload.");
          }
          const kvLabels = parseKeyValuePairs(opts.label, "--label");
          const comment = await resolved.client.reply(id, {
            ...(text !== undefined ? { body: text } : {}),
            ...(Object.keys(kvLabels).length > 0 ? { labels: kvLabels } : {}),
            ...(schema ? { schema } : {}),
            ...(opts.after ? { after: opts.after } : {}),
            ...(opts.internal ? { internal: true } : {}),
            ...(opts.idempotencyKey ? { idempotencyKey: opts.idempotencyKey } : {}),
          });

          if (opts.attach && opts.attach.length > 0) {
            const companyId = await resolved.resolveCompanyId();
            await resolved.uploadIssueAttachments(companyId, comment.issueId, opts.attach);
          }

          if (resolved.json) {
            console.log(JSON.stringify(comment, null, 2));
            return;
          }
          if (isScriptOutput(resolved)) {
            console.log(comment.id);
            return;
          }
          console.log(
            `${pc.cyan(comment.id)}  on ${comment.identifier}  ${pc.dim(`(${comment.cursor})`)}`,
          );
        } catch (err) {
          handleBoardError(err, opts);
        }
      }),
  );

  addBoardClientOptions(
    program
      .command("read")
      .description("Read a channel feed (e.g. build/) or full thread/task (e.g. PAP-142)")
      .argument("[target]", "Channel path or issue identifier/UUID", "general")
      .option("--label <expr>", "Filter by label expression (repeatable)", collectOption, [])
      .option("--status <status>", "Filter by issue status (repeatable or comma-separated)", collectOption, [])
      .option("--after <cursor>", "Return updates after cursor (evt_...)")
      .option("-n, --limit <n>", "Maximum number of items", (val) => Number.parseInt(val, 10))
      .action(async (target: string, opts: ReadOptions) => {
        try {
          const resolved = resolveBoardClient(opts);
          const statuses = splitCsvValues(opts.status) as Array<
            "backlog" | "todo" | "in_progress" | "in_review" | "blocked" | "done" | "cancelled"
          >;
          const result = await resolved.client.read(target, {
            ...(opts.label && opts.label.length > 0 ? { label: opts.label } : {}),
            ...(statuses.length > 0 ? { status: statuses } : {}),
            ...(opts.after ? { after: opts.after } : {}),
            ...(opts.limit !== undefined && Number.isFinite(opts.limit) ? { limit: opts.limit } : {}),
          });

          if (resolved.json) {
            console.log(JSON.stringify(result, null, 2));
            return;
          }
          if (result.kind === "channel") {
            formatReadPage(result, resolved);
          } else {
            formatThreadDetail(result, resolved);
          }
        } catch (err) {
          handleBoardError(err, opts);
        }
      }),
  );

  addBoardClientOptions(
    program
      .command("label")
      .description("Atomically set/unset key=value labels with optional compare-and-swap (--if)")
      .argument("<id>", "Issue identifier (e.g. PAP-50) or UUID")
      .argument("[kv...]", "Key=value pairs to set")
      .option("--set <k=v>", "Key=value pair to set (repeatable)", collectOption, [])
      .option("--unset <key>", "Label key(s) to remove (repeatable)", collectOption, [])
      .option("--if <k=v>", "CAS precondition: key=value, or key=null / key= when unset (repeatable)", collectOption, [])
      .option("--if-unset <key>", "CAS precondition: key must currently be unset (repeatable)", collectOption, [])
      .action(async (id: string, kvArgs: string[], opts: LabelOptions) => {
        try {
          const resolved = resolveBoardClient(opts);
          const setMap = parseKeyValuePairs([...(opts.set ?? []), ...kvArgs], "label");
          const ifMap: Record<string, string | null> = {};
          for (const rawIf of opts.if ?? []) {
            const eqIdx = rawIf.indexOf("=");
            if (eqIdx === -1) {
              throw new Error(`Invalid --if "${rawIf}": expected <key>=<value> or <key>=null`);
            }
            const key = rawIf.slice(0, eqIdx).trim();
            const val = rawIf.slice(eqIdx + 1).trim();
            if (!key) {
              throw new Error(`Invalid --if "${rawIf}": key must be non-empty`);
            }
            ifMap[key] = val === "" || val === "null" ? null : val;
          }
          for (const key of opts.ifUnset ?? []) {
            const trimmed = key.trim();
            if (trimmed) {
              ifMap[trimmed] = null;
            }
          }
          const unsetList = (opts.unset ?? []).map((k) => k.trim()).filter(Boolean);

          if (
            Object.keys(setMap).length === 0 &&
            unsetList.length === 0 &&
            Object.keys(ifMap).length === 0
          ) {
            throw new Error("Specify at least one <k=v>, --set <k=v>, --unset <key>, --if <k=v>, or --if-unset <key>.");
          }

          const result = await resolved.client.label(id, {
            ...(Object.keys(setMap).length > 0 ? { set: setMap } : {}),
            ...(unsetList.length > 0 ? { unset: unsetList } : {}),
            ...(Object.keys(ifMap).length > 0 ? { if: ifMap } : {}),
          });

          if (resolved.json) {
            console.log(JSON.stringify(result, null, 2));
            return;
          }
          const labelSummary = Object.entries(result.kvLabels)
            .map(([k, v]) => (v === "" ? `#${k}` : `${k}=${v}`))
            .join(" ");
          console.log(`${pc.cyan(id)}  ${labelSummary || pc.dim("(no labels)")}  ${pc.dim(`(${result.cursor})`)}`);
        } catch (err) {
          handleBoardError(err, opts);
        }
      }),
  );
}
