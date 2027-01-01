import { useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { dotInvitationsApi } from "../api/dotInvitations";
import { dotConnectionKey } from "../lib/dot-connection-query";
import { dotTestExpired, dotVerificationPrompt, dotVerificationTarget, type DotVerification, type DotVerificationTarget } from "../lib/dot-setup-prompt";
import { cn } from "../lib/utils";
import { AgentSetupPrompt } from "./AgentSetupPrompt";
import { CopyText } from "./CopyText";

export function DotVerificationPrompt({ target, align, className }: {
  target: DotVerificationTarget; align?: "end"; className?: string;
}) {
  const client = useQueryClient();
  const [blocked, setBlocked] = useState(false);
  const { companyId, agentId, userId, bindingId, generation } = target;
  return <div className={cn("min-w-0 space-y-2", className)}>
    <AgentSetupPrompt
      label="Copy verification prompt"
      title="Verify task updates"
      description="Send this to your Dot with the connected plugin attached."
      align={align}
      agent={{ name: "Dot", src: "/brands/adapters/openai-dot.svg" }}
      prompt={dotVerificationPrompt(target)}
      validatePrompt={async () => {
        const state = await dotInvitationsApi.connection(companyId, agentId, undefined, true).catch(() => undefined);
        const current = dotVerificationTarget(state, companyId, agentId, userId);
        if (current === "reconnect" || dotTestExpired(state?.binding)) {
          await client.invalidateQueries({ queryKey: dotConnectionKey(companyId, agentId, userId) });
          return false;
        }
        const matches = current !== "operator_required" && current?.bindingId === bindingId && current.generation === generation;
        setBlocked(!matches);
        return matches;
      }}
    />
    {blocked && <p role="status">Couldn’t verify this connection. Refresh the connection before copying.</p>}
  </div>;
}

export function DotManualPairingGuide({ resourceUrl, connected, verification }: {
  resourceUrl: string; connected: boolean; verification?: DotVerification;
}) {
  if (verification === "operator_required") {
    return <p className="text-sm text-muted-foreground">Ask the person who paired this Dot to finish verification in their ChatGPT conversation.</p>;
  }
  return (
    <details className="text-sm">
      <summary className="cursor-pointer font-medium">{connected ? "Finish setup in Dot" : "Set up the plugin manually"}</summary>
      {!connected && <ol className="mt-3 list-decimal space-y-2 pl-5 text-muted-foreground">
        <li>
          Open <a href="https://chatgpt.com/plugins" target="_blank" rel="noopener noreferrer" className="text-foreground underline underline-offset-4">Plugins in ChatGPT</a>,
          then choose <strong>Add → Add custom MCP server</strong>. If you already added a plugin for this Paperclip agent, reuse it and continue to connect it.
        </li>
        <li>
          Give the new plugin a distinct name and use this server URL.
          <CopyText text={resourceUrl} ariaLabel="Copy MCP server URL" title="Copy MCP server URL" containerClassName="my-1 flex" className="break-all text-left font-mono underline underline-offset-4" />
          Choose <strong>OAuth</strong> and verify that <strong>Client Identifier Metadata Document (CIMD)</strong> is selected under <strong>Advanced OAuth settings</strong>.
        </li>
        <li>
          Connect the plugin. Enter the one-use code from the setup prompt preview on Paperclip’s authorization page.
          Review the company, agent, and permissions before choosing <strong>Allow agent connection</strong>.
        </li>
      </ol>}
      <p className="mt-3 text-muted-foreground">
        {connected ? "Open your Dot conversation and attach the plugin if needed. If you sent the setup prompt, ask Dot to finish it."
          : "After you allow access, return here for the verification prompt."}
        {verification && " Otherwise, send this prompt to verify task updates."}
      </p>
      {connected && verification && <DotVerificationPrompt key={`${verification.bindingId}:${verification.generation}`} target={verification} className="mt-3" />}
    </details>
  );
}
