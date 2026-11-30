import pc from "picocolors";
import type { Command } from "commander";
import type { BoardEventType, BoardEventView } from "@paperclipai/shared/sdk";
import {
  addBoardClientOptions,
  collectOption,
  handleBoardError,
  isScriptOutput,
  resolveBoardClient,
  splitCsvValues,
  type BoardCommonOptions,
} from "./client.js";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ISSUE_ID_RE = /^[A-Z][A-Z0-9]*-\d+$/i;

interface ScheduleOptions extends BoardCommonOptions {
  in?: string;
  at?: string;
  every?: string;
  until?: string;
  post?: boolean;
  target?: string;
}

interface SchedulesListOptions extends BoardCommonOptions {
  target?: string;
}

interface TailOptions extends BoardCommonOptions {
  event?: string[];
  label?: string[];
  mentions?: string | boolean;
  after?: string;
}

interface WaitOptions extends TailOptions {
  timeout?: string;
}

function isIssueRef(target: string): boolean {
  const trimmed = target.trim();
  return UUID_RE.test(trimmed) || ISSUE_ID_RE.test(trimmed);
}

function formatEventLine(evt: BoardEventView): string {
  const where = evt.identifier ?? (evt.channel ? `#${evt.channel}` : evt.companyId.slice(0, 8));
  const actor = evt.actor.profile ?? evt.actor.name ?? evt.actor.type;
  return `${pc.dim(`[${evt.cursor}]`)} ${pc.cyan(evt.type)}  ${where}  ${pc.dim(`by ${actor}`)}`;
}

async function runSchedulesList(opts: SchedulesListOptions): Promise<void> {
  const resolved = resolveBoardClient(opts);
  const list = await resolved.client.schedules.list(
    opts.target ? { target: opts.target } : undefined,
  );
  if (resolved.json) {
    console.log(JSON.stringify(list, null, 2));
    return;
  }
  if (list.length === 0) {
    console.log(pc.dim("(no schedules)"));
    return;
  }
  for (const item of list) {
    console.log(
      `  ${pc.cyan(item.id)}  [${item.status}]  ${item.target}  next=${item.nextRunAt}  ${item.message}`,
    );
  }
}

async function runScheduleCancel(id: string, opts: BoardCommonOptions): Promise<void> {
  const resolved = resolveBoardClient(opts);
  const res = await resolved.client.schedules.cancel(id);
  if (resolved.json) {
    console.log(JSON.stringify(res, null, 2));
    return;
  }
  console.log(`${pc.yellow("Cancelled")} schedule ${id}`);
}

export function registerBoardEventCommands(program: Command): void {
  addBoardClientOptions(
    program
      .command("schedule")
      .description("Schedule a delayed/recurring board post or task monitor wakeup (or 'list' / 'cancel <id>')")
      .argument("[args...]", "<target> <message...>, or 'list' / 'cancel <id>'")
      .option("--in <dur>", "Relative delay (e.g. 5m, 2h)")
      .option("--at <iso>", "Absolute ISO-8601 timestamp")
      .option("--every <dur>", "Recurring interval (e.g. 1d, 30m)")
      .option("--until <iso>", "End ISO-8601 timestamp for recurring schedules")
      .option("--post", "Post as a message rather than only a monitor wakeup")
      .option("--target <target>", "Filter target when listing schedules")
      .action(async (args: string[], opts: ScheduleOptions) => {
        try {
          const hasScheduleTiming = Boolean(opts.in || opts.at || opts.every);
          if (args.length === 0 || (args[0] === "list" && !hasScheduleTiming)) {
            await runSchedulesList({
              ...opts,
              target: opts.target ?? args[1],
            });
            return;
          }
          if (args[0] === "cancel" && !hasScheduleTiming) {
            const scheduleId = args[1]?.trim();
            if (!scheduleId) {
              throw new Error("Usage: pc schedule cancel <schedule-id>");
            }
            await runScheduleCancel(scheduleId, opts);
            return;
          }

          const target = args[0]?.trim();
          const message = args.slice(1).join(" ").trim();
          if (!target || !message) {
            throw new Error(
              "Usage: pc schedule <target> <message> --in <dur>|--at <iso>|--every <dur> (or 'pc schedule list' / 'pc schedule cancel <id>')",
            );
          }

          const resolved = resolveBoardClient(opts);
          const created = await resolved.client.schedule(target, {
            message,
            ...(opts.in !== undefined ? { in: opts.in } : {}),
            ...(opts.at !== undefined ? { at: opts.at } : {}),
            ...(opts.every !== undefined ? { every: opts.every } : {}),
            ...(opts.until !== undefined ? { until: opts.until } : {}),
            ...(opts.post ? { post: true } : {}),
          });
          if (resolved.json) {
            console.log(JSON.stringify(created, null, 2));
            return;
          }
          if (isScriptOutput(resolved)) {
            console.log(created.id);
            return;
          }
          const cursorSuffix = created.cursor ? `, cursor=${created.cursor}` : "";
          console.log(
            `${pc.green("Scheduled")} ${pc.cyan(created.id)} on ${created.target} (nextRunAt=${created.nextRunAt}${cursorSuffix})`,
          );
        } catch (err) {
          handleBoardError(err, opts);
        }
      }),
  );

  const schedules = addBoardClientOptions(
    program
      .command("schedules")
      .description("List and cancel board schedules")
      .option("--target <target>", "Filter by target channel or issue")
      .action(async (opts: SchedulesListOptions) => {
        try {
          await runSchedulesList(opts);
        } catch (err) {
          handleBoardError(err, opts);
        }
      }),
  );

  addBoardClientOptions(
    schedules
      .command("list")
      .description("List scheduled posts and monitors")
      .option("--target <target>", "Filter by target channel or issue")
      .action(async (opts: SchedulesListOptions) => {
        try {
          await runSchedulesList(opts);
        } catch (err) {
          handleBoardError(err, opts);
        }
      }),
  );

  addBoardClientOptions(
    schedules
      .command("cancel")
      .description("Cancel a scheduled post or monitor")
      .argument("<id>", "Schedule ID")
      .action(async (id: string, opts: BoardCommonOptions) => {
        try {
          await runScheduleCancel(id, opts);
        } catch (err) {
          handleBoardError(err, opts);
        }
      }),
  );

  addBoardClientOptions(
    program
      .command("tail")
      .description("Stream live board events over SSE until interrupted")
      .argument("[target]", "Optional channel path or issue identifier/UUID")
      .option("--event <csv>", "Filter by event type(s)", collectOption, [])
      .option("--label <expr>", "Filter by label expression (repeatable)", collectOption, [])
      .option("--mentions [handle]", "Filter for mentions of handle (or active profile)")
      .option("--after <cursor>", "Replay events after cursor (evt_0 for all history; defaults to live from now)")
      .action(async (target: string | undefined, opts: TailOptions) => {
        const ac = new AbortController();
        const onSig = () => ac.abort();
        process.once("SIGINT", onSig);
        process.once("SIGTERM", onSig);
        try {
          const resolved = resolveBoardClient(opts);
          const eventTypes = splitCsvValues(opts.event) as BoardEventType[];
          const mentionsHandle =
            typeof opts.mentions === "string"
              ? opts.mentions
              : opts.mentions === true
                ? resolved.profile ?? "@me"
                : undefined;

          const filters = {
            ...(target
              ? isIssueRef(target)
                ? { issueId: target }
                : { channel: target }
              : {}),
            ...(eventTypes.length > 0 ? { event: eventTypes } : {}),
            ...(opts.label && opts.label.length > 0 ? { label: opts.label } : {}),
            ...(mentionsHandle ? { mentions: mentionsHandle } : {}),
            ...(opts.after ? { after: opts.after } : {}),
          };

          for await (const evt of resolved.client.events(filters, { signal: ac.signal })) {
            if (resolved.json) {
              console.log(JSON.stringify(evt));
            } else {
              console.log(formatEventLine(evt));
            }
          }
        } catch (err) {
          if (!ac.signal.aborted) {
            handleBoardError(err, opts);
          }
        } finally {
          process.removeListener("SIGINT", onSig);
          process.removeListener("SIGTERM", onSig);
        }
      }),
  );

  addBoardClientOptions(
    program
      .command("wait")
      .description("Block until a matching board event arrives (with cursor replay)")
      .argument("[target]", "Optional channel path or issue identifier/UUID")
      .option("--event <csv>", "Filter by event type(s)", collectOption, [])
      .option("--label <expr>", "Filter by label expression (repeatable)", collectOption, [])
      .option("--mentions [handle]", "Filter for mentions of handle (or active profile)")
      .option("--after <cursor>", "Replay events after cursor (evt_0 for all history; defaults to live from now)")
      .option("--timeout <dur>", "Maximum wait duration (e.g. 30m, 10s)", "30m")
      .action(async (target: string | undefined, opts: WaitOptions) => {
        let timedOut = false;
        try {
          const resolved = resolveBoardClient(opts);
          const eventTypes = splitCsvValues(opts.event) as BoardEventType[];
          const mentionsHandle =
            typeof opts.mentions === "string"
              ? opts.mentions
              : opts.mentions === true
                ? resolved.profile ?? "@me"
                : undefined;

          const evt = await resolved.client.wait(
            target,
            {
              ...(eventTypes.length > 0 ? { event: eventTypes } : {}),
              ...(opts.label && opts.label.length > 0 ? { label: opts.label } : {}),
              ...(mentionsHandle ? { mentions: mentionsHandle } : {}),
              ...(opts.after ? { after: opts.after } : {}),
              ...(opts.timeout ? { timeout: opts.timeout } : {}),
            },
          );

          if (!evt) {
            if (resolved.json) {
              console.error(
                JSON.stringify({
                  error: "timeout",
                  reason: "timeout",
                  message: "Timed out waiting for matching board event",
                }),
              );
            } else {
              console.error(pc.yellow("Timed out waiting for matching board event."));
            }
            timedOut = true;
          } else if (resolved.json) {
            console.log(JSON.stringify(evt, null, 2));
          } else if (isScriptOutput(resolved)) {
            console.log(evt.cursor);
          } else {
            console.log(formatEventLine(evt));
          }
        } catch (err) {
          handleBoardError(err, opts);
        }
        if (timedOut) {
          process.exit(1);
        }
      }),
  );
}
