import type { DotVerification } from "../lib/dot-setup-prompt";
import { AgentSetupPrompt } from "./AgentSetupPrompt";
import { CopyText } from "./CopyText";
import { DotConnectionPrompt } from "./DotConnectionPrompt";

export type DotManualPairingCode = {
  code: string;
  validate: () => Promise<boolean>;
};

/** The steps only a person can do: Dot cannot add a private plugin to ChatGPT itself. */
export function DotPluginSteps({ resourceUrl, pairingCode }: { resourceUrl: string; pairingCode?: DotManualPairingCode }) {
  return <ol className="list-decimal space-y-3 pl-5 text-sm text-muted-foreground">
    <li>
      Open <a href="https://chatgpt.com/plugins" target="_blank" rel="noopener noreferrer" className="text-foreground underline underline-offset-4">Plugins in ChatGPT</a>{" "}
      and choose <strong>Add → Add custom MCP server</strong>. If you already added a plugin for this agent, reuse it and skip to step 3.
    </li>
    <li>
      Name the plugin and paste this server URL.
      <CopyText text={resourceUrl} ariaLabel="Copy MCP server URL" title="Copy MCP server URL" containerClassName="my-1 flex" className="break-all text-left font-mono underline underline-offset-4" />
      Keep the other settings, accept ChatGPT’s custom server warning, then create the plugin.
    </li>
    <li>
      Connect the plugin and enter your one-use code on the Paperclip page that opens.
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
      /></div>}{" "}
      Check the company, agent, and permissions, then choose <strong>Allow agent connection</strong>.
    </li>
  </ol>;
}

/** Collapsed guide for Runtime, where the connection may already exist. */
export function DotManualPairingGuide({ resourceUrl, connected, verification, pairingCode }: {
  resourceUrl: string; connected: boolean; verification?: DotVerification; pairingCode?: DotManualPairingCode;
}) {
  if (verification === "operator_required") {
    return <p className="text-sm text-muted-foreground">Ask the person who paired this Dot to finish verification in their ChatGPT conversation.</p>;
  }
  return (
    <details className="text-sm">
      <summary className="cursor-pointer font-medium">{connected ? "Finish setup in Dot" : "Set up the plugin manually"}</summary>
      {!connected && <div className="mt-3"><DotPluginSteps resourceUrl={resourceUrl} pairingCode={pairingCode} /></div>}
      <p className="mt-3 text-muted-foreground">
        {connected ? "Open your Dot conversation and attach the plugin if needed. If you sent the setup prompt, ask Dot to finish it."
          : "After you allow access, return here for the verification prompt."}
        {verification && " Otherwise, send this prompt to verify task updates."}
      </p>
      {connected && verification && <DotConnectionPrompt purpose="verify" key={`${verification.bindingId}:${verification.generation}`} target={verification} className="mt-3" />}
    </details>
  );
}
