import { and, eq, sql } from "drizzle-orm";
import { chatActions, type Db } from "@paperclipai/db";
import { HttpError, forbidden } from "../../errors.js";
import type { SlackTaskAuthority } from "./slack-authority.js";
import {
  object,
  type slackClient,
  type SlackObject,
} from "./slack-client.js";
import {
  extractSlackFileShareChannels,
  extractSlackMessageFiles,
} from "./slack-forwarded-messages.js";
import { slackMessage } from "./slack-message.js";
import {
  authorizeSlackChannel,
  authorizeSlackWrite,
  recordSlackReadBoundary,
} from "./slack-access.js";

export async function authorizeSlackDocument(
  db: Db,
  authority: SlackTaskAuthority,
  api: ReturnType<typeof slackClient>,
  args: SlackObject,
  write: boolean,
) {
  const [created] = await db
    .select()
    .from(chatActions)
    .where(
      and(
        eq(chatActions.companyId, authority.endpoint.companyId),
        eq(chatActions.endpointId, authority.endpoint.id),
        eq(chatActions.kind, "slack_tool_write"),
        eq(chatActions.status, "processed"),
        sql`${chatActions.payload}->'binding'->>'issueId' = ${authority.issueId}`,
        sql`${chatActions.payload}->>'userId' = ${authority.userId}`,
        sql`${chatActions.payload}->'args'->>'channel' = ${args.channel}`,
        sql`(${chatActions.result}->>'canvasId' = ${args.file} or ${chatActions.result}->>'listId' = ${args.file})`,
      ),
    );
  let linkedTopLevel = false;
  if (!created) {
    if (!args.ts)
      throw forbidden("Supply the message that links this document");
    const message = await slackMessage(api, args);
    const topLevelFiles = message
      ? extractSlackMessageFiles(message, { includeForwarded: false })
      : [];
    linkedTopLevel = topLevelFiles.some((file) => file.id === args.file);
    const linkedForwarded =
      !linkedTopLevel && !write && message
        ? extractSlackMessageFiles(message, { includeForwarded: true }).some(
            (file) => file.id === args.file,
          )
        : false;
    if (!message || (!linkedTopLevel && !linkedForwarded))
      throw forbidden("Document must be linked from the authorized message");
  }
  const file = object((await api("files.info", { file: args.file })).file);
  if (file.id !== args.file)
    throw forbidden("Slack did not verify the requested document");
  if (!write && !created && !linkedTopLevel) {
    // Nested attachment file IDs are not provider-authenticated as shared in
    // args.channel. Require files.info to prove either direct sharing into
    // args.channel or access via a channel the linked requester may read.
    const destinations = extractSlackFileShareChannels(file);
    if (!destinations.includes(String(args.channel))) {
      let authorizedSource: SlackObject | null = null;
      let dmBoundaryError: HttpError | null = null;
      for (const destChannel of destinations) {
        try {
          const sourceChannel = await authorizeSlackChannel(
            authority,
            api,
            destChannel,
          );
          await recordSlackReadBoundary(db, authority, sourceChannel);
          authorizedSource = sourceChannel;
          break;
        } catch (error) {
          if (error instanceof HttpError && error.status === 403) {
            if (error.message.includes("in a DM")) {
              dmBoundaryError = error;
            }
            continue;
          }
          throw error;
        }
      }
      if (!authorizedSource) {
        throw (
          dmBoundaryError ??
          forbidden(
            "Forwarded document is not accessible to the linked requester in any shared channel",
          )
        );
      }
    }
  }
  if (write) {
    const [privateSource] = await db
      .select({ id: chatActions.id })
      .from(chatActions)
      .where(
        and(
          eq(chatActions.companyId, authority.endpoint.companyId),
          eq(chatActions.endpointId, authority.endpoint.id),
          eq(chatActions.kind, "slack_private_source"),
          sql`${chatActions.payload}->>'issueId' = ${authority.issueId}`,
        ),
      )
      .limit(1);
    if (privateSource)
      throw forbidden(
        "Slack does not expose a complete document sharing audience. Deliver private research as a message or upload in its source channel or your DM instead.",
      );
    const shares = object(file.shares);
    const destinations = [
      ...Object.keys(object(shares.public)),
      ...Object.keys(object(shares.private)),
    ];
    if (!created && !destinations.includes(String(args.channel)))
      throw forbidden("Slack did not provide verifiable document destinations");
    for (const channel of destinations)
      await authorizeSlackWrite(db, authority, api, channel);
  }
  return file;
}
