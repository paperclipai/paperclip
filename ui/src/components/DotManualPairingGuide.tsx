import type { DotVerification } from "../lib/dot-setup-prompt";
import { AgentSetupPrompt } from "./AgentSetupPrompt";
import { CopyText } from "./CopyText";
import { DotConnectionPrompt } from "./DotConnectionPrompt";

export type DotManualPairingCode = {
  code: string;
  validate: () => Promise<boolean>;
};

export function DotManualPairingGuide({ resourceUrl, connected, verification, pairingCode }: {
  resourceUrl: string; connected: boolean; verification?: DotVerification; pairingCode?: DotManualPairingCode;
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
          Connect the plugin. {pairingCode ? "Enter this one-use code on Paperclip’s authorization page." : "Enter the one-use code from the setup prompt preview on Paperclip’s authorization page."}
          {pairingCode && <div className="my-2"><AgentSetupPrompt
            prompt={pairingCode.code}
            validatePrompt={pairingCode.validate}
            label="Copy pairing code"
            title="One-use pairing code"
            description="Review the company, agent, and permissions before allowing access."
            agent={{ name: "Dot", src: "/brands/adapters/openai-dot.svg" }}
            copyLabels={{
              preview: "Pairing code", button: "Copy code", copiedAnnouncement: "Pairing code copied.",
              helper: "Use the code on Paperclip’s authorization page.",
              failed: "Could not copy automatically. Select and copy the code above, or try again.",
            }}
          /></div>}
          Review the company, agent, and permissions before choosing <strong>Allow agent connection</strong>.
        </li>
      </ol>}
      <p className="mt-3 text-muted-foreground">
        {connected ? "Open your Dot conversation and attach the plugin if needed. If you sent the setup prompt, ask Dot to finish it."
          : pairingCode ? "After you allow access, return here for the prompt to finish setup in Dot." : "After you allow access, return here for the verification prompt."}
        {verification && " Otherwise, send this prompt to verify task updates."}
      </p>
      {connected && verification && <DotConnectionPrompt purpose="verify" key={`${verification.bindingId}:${verification.generation}`} target={verification} className="mt-3" />}
    </details>
  );
}
