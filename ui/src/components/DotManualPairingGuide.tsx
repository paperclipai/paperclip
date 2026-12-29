import { CopyText } from "./CopyText";

export function DotManualPairingGuide({ resourceUrl, connected }: { resourceUrl: string; connected: boolean }) {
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
        Open your Dot conversation, attach the plugin if needed, and ask Dot to finish the setup prompt.
      </p>
    </details>
  );
}
