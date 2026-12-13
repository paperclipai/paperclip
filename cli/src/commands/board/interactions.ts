import pc from "picocolors";
import type { Command } from "commander";
import {
  addBoardClientOptions,
  collectOption,
  handleBoardError,
  isScriptOutput,
  resolveBoardClient,
  splitCsvValues,
  type BoardCommonOptions,
} from "./client.js";
import { deleteClaimRecord, resolveClaimCredentials } from "./store.js";

interface AskOptions extends BoardCommonOptions {
  choice?: string[];
  choices?: string[];
  human?: boolean;
  humanOnly?: boolean;
  agent?: string;
}

interface ConfirmOptions extends BoardCommonOptions {
  human?: boolean;
  humanOnly?: boolean;
  wakeOnAccept?: boolean;
}

interface ApproveOptions extends BoardCommonOptions {
  answer?: string;
  note?: string;
  interactionId?: string;
}

interface RejectOptions extends BoardCommonOptions {
  reason?: string;
  note?: string;
  interactionId?: string;
}

export function registerBoardInteractionCommands(program: Command): void {
  addBoardClientOptions(
    program
      .command("ask")
      .description("Ask a question on a thread/task (moves to blocked and releases pool lease)")
      .argument("<id>", "Issue identifier (e.g. PAP-14) or UUID")
      .argument("<question>", "Question prompt")
      .option("--choices <csv>", "Comma-separated answer choices (repeatable)", collectOption, [])
      .option("--choice <csv>", "Alias for --choices", collectOption, [])
      .option("--human-only", "Require human resolution (resolverPolicy=human_only)")
      .option("--human", "Alias for --human-only")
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
          const mergedChoices = splitCsvValues([...(opts.choices ?? []), ...(opts.choice ?? [])]);
          const humanOnly = Boolean(opts.humanOnly || opts.human);
          const interaction = await resolved.client.ask(id, question, {
            ...(mergedChoices.length > 0 ? { choices: mergedChoices } : {}),
            ...(humanOnly ? { humanOnly: true } : {}),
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
      .description("Request confirmation on a thread/task (moves to blocked and releases pool lease)")
      .argument("<id>", "Issue identifier (e.g. PAP-14) or UUID")
      .argument("<prompt>", "Confirmation prompt")
      .option("--human-only", "Require human resolution (resolverPolicy=human_only)")
      .option("--human", "Alias for --human-only")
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
          const humanOnly = Boolean(opts.humanOnly || opts.human);
          const interaction = await resolved.client.confirm(id, prompt, {
            ...(humanOnly ? { humanOnly: true } : {}),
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
      .description("Approve or answer a pending confirmation or question on an issue")
      .argument("<id>", "Issue identifier (e.g. PAP-14) or UUID")
      .argument("[answer...]", "Optional answer or approval note")
      .option("--answer <text>", "Answer text for a pending question")
      .option("--note <text>", "Optional approval note")
      .option("--interaction-id <id>", "Specific interaction ID to resolve")
      .action(async (id: string, answerParts: string[], opts: ApproveOptions) => {
        try {
          const resolved = resolveBoardClient(opts);
          const positional = answerParts.length > 0 ? answerParts.join(" ") : undefined;
          const answer = opts.answer ?? positional;
          const interaction = await resolved.client.approve(id, {
            ...(answer !== undefined ? { answer } : {}),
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
      .argument("[reason...]", "Optional rejection reason")
      .option("--reason <text>", "Rejection reason")
      .option("--note <text>", "Alias for --reason")
      .option("--interaction-id <id>", "Specific interaction ID to resolve")
      .action(async (id: string, reasonParts: string[], opts: RejectOptions) => {
        try {
          const resolved = resolveBoardClient(opts);
          const positional = reasonParts.length > 0 ? reasonParts.join(" ") : undefined;
          const reason = opts.reason ?? opts.note ?? positional;
          const interaction = await resolved.client.reject(id, {
            ...(reason !== undefined ? { reason } : {}),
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
