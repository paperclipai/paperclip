import pc from "picocolors";
import type { Command } from "commander";
import {
  addBoardClientOptions,
  handleBoardError,
  isScriptOutput,
  resolveBoardClient,
  splitCsvValues,
  type BoardCommonOptions,
} from "./client.js";
import { deleteClaimRecord, resolveClaimCredentials } from "./store.js";

interface AskOptions extends BoardCommonOptions {
  choice?: string;
  human?: boolean;
  agent?: string;
}

interface ConfirmOptions extends BoardCommonOptions {
  human?: boolean;
  wakeOnAccept?: boolean;
}

interface ApproveOptions extends BoardCommonOptions {
  note?: string;
  interactionId?: string;
}

interface RejectOptions extends BoardCommonOptions {
  reason?: string;
  interactionId?: string;
}

export function registerBoardInteractionCommands(program: Command): void {
  addBoardClientOptions(
    program
      .command("ask")
      .description("Ask a question on a thread/task (moves to in_review and releases pool lease)")
      .argument("<id>", "Issue identifier (e.g. PAP-14) or UUID")
      .argument("<question>", "Question prompt")
      .option("--choice <csv>", "Comma-separated answer choices")
      .option("--human", "Require human resolution (resolverPolicy=human_only)")
      .option("--agent <id>", "Target agent ID or handle")
      .action(async (id: string, question: string, opts: AskOptions) => {
        try {
          const resolved = resolveBoardClient(opts);
          const companyId = await resolved.resolveCompanyId();
          const claim = resolveClaimCredentials({
            companyId,
            issueRef: id,
            activeProfile: resolved.profile,
            requireClaim: false,
          });
          const choices = opts.choice ? splitCsvValues([opts.choice]) : undefined;
          const interaction = await resolved.client.ask(id, question, {
            ...(choices && choices.length > 0 ? { choices } : {}),
            ...(opts.human ? { humanOnly: true } : {}),
            ...(opts.agent ? { agent: opts.agent } : {}),
            ...(claim ? { claimToken: claim.claimToken } : {}),
          });
          if (claim?.source === "store") {
            deleteClaimRecord(companyId, id);
          }

          if (resolved.json) {
            console.log(JSON.stringify(interaction, null, 2));
            return;
          }
          if (isScriptOutput(resolved)) {
            console.log(interaction.id);
            return;
          }
          console.log(
            `${pc.cyan(interaction.identifier)}  asked (${interaction.id})  ${pc.dim(`status=${interaction.status}`)}`,
          );
        } catch (err) {
          handleBoardError(err, opts);
        }
      }),
  );

  addBoardClientOptions(
    program
      .command("confirm")
      .description("Request confirmation on a thread/task (moves to in_review and releases pool lease)")
      .argument("<id>", "Issue identifier (e.g. PAP-14) or UUID")
      .argument("<prompt>", "Confirmation prompt")
      .option("--human", "Require human resolution (resolverPolicy=human_only)")
      .option("--wake-on-accept", "Wake assignee when accepted")
      .action(async (id: string, prompt: string, opts: ConfirmOptions) => {
        try {
          const resolved = resolveBoardClient(opts);
          const companyId = await resolved.resolveCompanyId();
          const claim = resolveClaimCredentials({
            companyId,
            issueRef: id,
            activeProfile: resolved.profile,
            requireClaim: false,
          });
          const interaction = await resolved.client.confirm(id, prompt, {
            ...(opts.human ? { humanOnly: true } : {}),
            ...(opts.wakeOnAccept ? { wakeOnAccept: true } : {}),
            ...(claim ? { claimToken: claim.claimToken } : {}),
          });
          if (claim?.source === "store") {
            deleteClaimRecord(companyId, id);
          }

          if (resolved.json) {
            console.log(JSON.stringify(interaction, null, 2));
            return;
          }
          if (isScriptOutput(resolved)) {
            console.log(interaction.id);
            return;
          }
          console.log(
            `${pc.cyan(interaction.identifier)}  confirmation (${interaction.id})  ${pc.dim(`status=${interaction.status}`)}`,
          );
        } catch (err) {
          handleBoardError(err, opts);
        }
      }),
  );

  addBoardClientOptions(
    program
      .command("approve")
      .description("Approve a pending confirmation or question on an issue")
      .argument("<id>", "Issue identifier (e.g. PAP-14) or UUID")
      .option("--note <text>", "Optional approval note")
      .option("--interaction-id <id>", "Specific interaction ID to resolve")
      .action(async (id: string, opts: ApproveOptions) => {
        try {
          const resolved = resolveBoardClient(opts);
          const interaction = await resolved.client.approve(id, {
            ...(opts.note !== undefined ? { note: opts.note } : {}),
            ...(opts.interactionId ? { interactionId: opts.interactionId } : {}),
          });
          if (resolved.json) {
            console.log(JSON.stringify(interaction, null, 2));
            return;
          }
          console.log(
            `${pc.green("Approved")} ${pc.cyan(interaction.identifier)} (${interaction.id})`,
          );
        } catch (err) {
          handleBoardError(err, opts);
        }
      }),
  );

  addBoardClientOptions(
    program
      .command("reject")
      .description("Reject a pending confirmation or question on an issue")
      .argument("<id>", "Issue identifier (e.g. PAP-14) or UUID")
      .option("--reason <text>", "Rejection reason")
      .option("--interaction-id <id>", "Specific interaction ID to resolve")
      .action(async (id: string, opts: RejectOptions) => {
        try {
          const resolved = resolveBoardClient(opts);
          const interaction = await resolved.client.reject(id, {
            ...(opts.reason !== undefined ? { reason: opts.reason } : {}),
            ...(opts.interactionId ? { interactionId: opts.interactionId } : {}),
          });
          if (resolved.json) {
            console.log(JSON.stringify(interaction, null, 2));
            return;
          }
          console.log(
            `${pc.yellow("Rejected")} ${pc.cyan(interaction.identifier)} (${interaction.id})`,
          );
        } catch (err) {
          handleBoardError(err, opts);
        }
      }),
  );
}
