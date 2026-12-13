import { useEffect, useMemo, useState, type ReactNode } from "react";
import { ChevronRight } from "lucide-react";
import type { AppDefinition, ConnectionMethodDef } from "@paperclipai/shared";
import { AgentSetupPrompt } from "@/components/AgentSetupPrompt";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";

export interface GoogleOAuthAgentSetupPromptInput {
  entry: Pick<AppDefinition, "name" | "docsUrl" | "setupPrerequisite">;
  method: Pick<ConnectionMethodDef, "capabilityProfile" | "guidanceMd" | "consoleLinks" | "defaults">;
  callbackUrl: string | null;
}

/**
 * Builds the copy-and-paste prompt handed to a user's external coding agent
 * (Claude Code, Codex, ChatGPT, etc.) when setting up a self-hosted Google
 * OAuth 2.0 client for any Google Workspace connector.
 */
export function buildGoogleOAuthAgentSetupPrompt({
  entry,
  method,
  callbackUrl,
}: GoogleOAuthAgentSetupPromptInput): string {
  const capabilityLabel = method.capabilityProfile?.label;
  const registerUrl = method.consoleLinks?.register ?? "https://console.cloud.google.com/auth/clients";
  const docsUrl = method.consoleLinks?.docs ?? entry.docsUrl ?? null;
  const scopes = method.defaults?.scopesHint ?? [];
  const redirectDisplay = callbackUrl ?? "<Paperclip callback URL from Advanced>";

  const lines: string[] = [
    `Set up a Google Cloud OAuth 2.0 Web application client so my self-hosted Paperclip server can connect to ${entry.name}${capabilityLabel ? ` (${capabilityLabel})` : ""}.`,
    "",
    "Details:",
    `- App: ${entry.name}`,
    ...(capabilityLabel ? [`- Access level: ${capabilityLabel}`] : []),
    `- Authorized redirect URI (Paperclip callback URL): ${redirectDisplay}`,
    `- Google Cloud OAuth clients page: ${registerUrl}`,
    ...(docsUrl ? [`- Reference docs: ${docsUrl}`] : []),
    ...(method.guidanceMd ? [`- Connector requirements: ${method.guidanceMd}`] : []),
    ...(entry.setupPrerequisite
      ? [`- Prerequisite: ${entry.setupPrerequisite.title} — ${entry.setupPrerequisite.description}`]
      : []),
  ];

  if (scopes.length > 0) {
    lines.push("", "Required OAuth scopes:");
    for (const scope of scopes) {
      lines.push(`- ${scope}`);
    }
  }

  lines.push(
    "",
    "Steps:",
    "1. Check if `gcloud` is installed and signed in (`gcloud auth list` and `gcloud config get-value project`). Tell me which Google Cloud project is active and confirm whether to use it or choose/create another.",
    `2. Enable the required Google APIs in that project${method.guidanceMd ? ` (${method.guidanceMd})` : ` for ${entry.name}`}. Use \`gcloud services enable\` where supported, or walk me through enabling any preview or MCP APIs in Google Cloud Console.`,
    "3. Ensure the Google Auth Platform / OAuth consent screen is configured for that project, includes the OAuth scopes listed above, and lists my Google account as a test user if the app is in Testing mode.",
    `4. Create (or reuse) a Web application OAuth 2.0 client at ${registerUrl} with this exact Authorized redirect URI: ${redirectDisplay}. If the CLI cannot create Web OAuth clients directly, guide me step by step in Google Cloud Console.`,
    "5. Give me the Client ID and Client secret so I can paste them into Paperclip under Advanced and click Continue to sign in.",
  );

  return lines.join("\n");
}

export interface GoogleOAuthAgentSetupProps {
  entry: AppDefinition;
  method: ConnectionMethodDef;
  callbackUrl: string | null;
  /** Opens Advanced automatically when credentials are already filled (e.g. reconnect/resume). */
  hasCredentials?: boolean;
  /** Reopens Advanced whenever a connection or OAuth error needs attention. */
  error?: string | null;
  /** Manual OAuth client form rendered inside the Advanced disclosure. */
  manualFields: ReactNode;
}

/**
 * Agent-first setup for self-hosted Google OAuth connectors.
 * Shows the copy-paste agent prompt by default and tucks the manual OAuth
 * client form (callback URL, Client ID, Client secret) under Advanced.
 */
export function GoogleOAuthAgentSetup({
  entry,
  method,
  callbackUrl,
  hasCredentials = false,
  error = null,
  manualFields,
}: GoogleOAuthAgentSetupProps) {
  const [advancedOpen, setAdvancedOpen] = useState(hasCredentials || Boolean(error));

  useEffect(() => {
    if (hasCredentials) setAdvancedOpen(true);
  }, [hasCredentials]);

  useEffect(() => {
    if (error) setAdvancedOpen(true);
  }, [error]);

  const prompt = useMemo(
    () => buildGoogleOAuthAgentSetupPrompt({ entry, method, callbackUrl }),
    [entry, method, callbackUrl],
  );

  return (
    <div className="space-y-4" data-testid="self-hosted-google-agent-setup">
      <div className="space-y-3">
        <p className="text-sm text-muted-foreground">
          <span className="text-foreground">Have your agent set up a Google OAuth client for {entry.name}.</span>{" "}
          Paste this prompt into an agent such as Claude Code, Codex, or ChatGPT. It will help enable the required
          APIs, register Paperclip’s callback URL, and give you a Client ID and Client secret to paste under Advanced.
        </p>
        <AgentSetupPrompt
          prompt={prompt}
          label="Set it up with your agent"
          title={`Set up ${entry.name} with your agent`}
          description={`Paste this into your agent to set up a Google OAuth client for ${entry.name}, then paste the Client ID and Client secret under Advanced.`}
          side="bottom"
        />
      </div>

      <Collapsible open={advancedOpen} onOpenChange={setAdvancedOpen}>
        <CollapsibleTrigger className="group flex items-center gap-1 text-sm font-medium text-muted-foreground hover:text-foreground">
          <ChevronRight className="h-4 w-4 transition-transform group-data-[state=open]:rotate-90" />
          Advanced
        </CollapsibleTrigger>
        <CollapsibleContent className="mt-3">
          {manualFields}
        </CollapsibleContent>
      </Collapsible>
    </div>
  );
}
