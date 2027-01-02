import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { ChevronRight, Loader2 } from "lucide-react";
import type {
  AgentSetupOAuthClientResult,
  AgentSetupProgressHandoff,
  AgentSetupProgressPurpose,
  AppDefinition,
  ConnectionMethodDef,
} from "@paperclipai/shared";
import { agentSetupProgressApi } from "@/api/agentSetupProgress";
import { AgentSetupPrompt } from "@/components/AgentSetupPrompt";
import {
  AgentSetupProgressPanel,
  agentSetupProgressInstructions,
  useAgentSetupProgress,
  type AgentSetupProgressClient,
  type AgentSetupStep,
} from "@/components/AgentSetupProgress";
import { InlineBanner } from "@/components/InlineBanner";
import { Button } from "@/components/ui/button";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";

/** Suggested checklist steps for the external setup agent; it may adjust them as it works. */
export const CUSTOMER_OAUTH_AGENT_SETUP_STEPS: AgentSetupStep[] = [
  { key: "open-console", title: "Open developer console and sign in" },
  { key: "create-app", title: "Create or open OAuth 2.0 app" },
  { key: "configure-oauth", title: "Configure callback URL and scopes" },
  { key: "send-credentials", title: "Send OAuth client to Paperclip" },
];

export interface CustomerOAuthAgentSetupPromptInput {
  entry: Pick<AppDefinition, "name" | "docsUrl" | "setupPrerequisite"> & { slug?: AppDefinition["slug"] };
  method: Pick<
    ConnectionMethodDef,
    "capabilityProfile" | "guidanceMd" | "consoleLinks" | "defaults" | "oauthClientSecretRequired"
  >;
  callbackUrl: string | null;
  /** Live setup checklist handoff; when present, embeds progress reporting and direct credential delivery. */
  handoff?: AgentSetupProgressHandoff | null;
}

/**
 * Builds the copy-and-paste prompt handed to a user's external coding agent
 * (Claude Code, Codex, ChatGPT, etc.) when setting up a customer-owned OAuth
 * 2.0 app from connector definition metadata.
 */
export function buildCustomerOAuthAgentSetupPrompt({
  entry,
  method,
  callbackUrl,
  handoff = null,
}: CustomerOAuthAgentSetupPromptInput): string {
  const capabilityLabel = method.capabilityProfile?.label;
  const registerUrl = method.consoleLinks?.register ?? null;
  const docsUrl = method.consoleLinks?.docs ?? entry.docsUrl ?? null;
  const scopes = method.defaults?.scopesHint ?? [];
  const redirectDisplay = callbackUrl ?? "<Paperclip callback URL from Advanced>";
  const secretRequired = method.oauthClientSecretRequired === true;
  const credentialPairLabel = secretRequired
    ? "Client ID and Client secret"
    : "Client ID (and Client secret if the app is a confidential client)";
  const progressInstructions = handoff
    ? agentSetupProgressInstructions(handoff, CUSTOMER_OAUTH_AGENT_SETUP_STEPS)
    : null;

  const lines: string[] = [
    `Set up an OAuth 2.0 app so my Paperclip server can connect to ${entry.name}${capabilityLabel ? ` (${capabilityLabel})` : ""}.`,
    "",
    "How to work with me:",
    "- Assume I am a non-technical user — I do not know about OAuth, redirect URIs, or developer consoles. Guide me gently in plain, jargon-free language.",
    `- Use your browser (built-in browser, Playwright, Chrome/CDP, etc.) to do the setup in ${entry.name}’s developer console for me. Do not ask me to click through developer settings or paste scopes myself unless you genuinely have no browser tool.`,
    "- Aim to have me only sign in (or approve 2FA / billing if required) in your browser window, and nothing else.",
    "- Stop and ask me to step in if you hit a CAPTCHA, MFA/2FA challenge, identity check, or billing prompt — never attempt to solve or bypass a CAPTCHA.",
    "- Never print, echo, log, save to disk, or screenshot any secret values (such as a Client secret or bearer token) in terminal output, files, screenshots, progress updates, or the finish summary.",
    `- Pick sensible defaults yourself (app name "Paperclip", OAuth 2.0 settings, callback URL, and scopes) so I do not have to decide on technical options.`,
    "- End every turn with the single next thing I need to do to help you. Never dump a long checklist of manual developer-console steps for me to follow.",
    ...(progressInstructions ? ["", progressInstructions] : []),
    "",
    "Details:",
    `- App: ${entry.name}`,
    ...(capabilityLabel ? [`- Access level: ${capabilityLabel}`] : []),
    `- Redirect / callback URL: ${redirectDisplay}`,
    ...(registerUrl ? [`- Developer console: ${registerUrl}`] : []),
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

  const deliveryStep = handoff?.urls.oauthClient
    ? [
        `4. Send the ${credentialPairLabel} directly to Paperclip (never print, log, save to disk, screenshot, or include the Client secret in progress updates or the finish summary):`,
        secretRequired
          ? `   curl -sS -X POST ${handoff.urls.oauthClient} -H "Authorization: Bearer ${handoff.token}" -H "Content-Type: application/json" -d '{"clientId":"<CLIENT_ID>","clientSecret":"<CLIENT_SECRET>"}'`
          : `   curl -sS -X POST ${handoff.urls.oauthClient} -H "Authorization: Bearer ${handoff.token}" -H "Content-Type: application/json" -d '{"clientId":"<CLIENT_ID>","clientSecret":"<CLIENT_SECRET_OR_OMIT_IF_PKCE_PUBLIC>"}'`,
        "   Then mark send-credentials done and call finish with a short non-secret summary so I can click Continue to sign in.",
      ].join("\n")
    : `4. Hand me the ${credentialPairLabel} directly so I can paste them into Paperclip under Advanced and click Continue to sign in — never log, save to disk, or screenshot the Client secret.`;

  lines.push(
    "",
    "Steps:",
    `1. Open ${registerUrl ? `${entry.name}’s developer console (${registerUrl})` : `${entry.name}’s developer console`} in your browser. If I need to sign in, complete a CAPTCHA/2FA check, or add billing/credits, stop and ask me gently and wait for me.`,
    `2. Create a dedicated OAuth 2.0 app named "Paperclip" (or reuse an existing Paperclip app) — never modify an unrelated production app without my confirmation.`,
    `3. Configure OAuth 2.0 with this exact callback / redirect URL: ${redirectDisplay}${scopes.length > 0 ? " and enable the required permissions/scopes listed above" : ""}. Retrieve the ${credentialPairLabel} without printing, logging, saving to disk, or screenshotting any secret values.`,
    deliveryStep,
  );

  return lines.join("\n");
}

export interface OAuthAgentSetupShellProps {
  entry: AppDefinition;
  method: ConnectionMethodDef;
  purpose: Extract<AgentSetupProgressPurpose, "google_oauth_connection" | "oauth_connection">;
  testId: string;
  leadHeadline: string;
  handoffBody: string;
  manualBody: string;
  handoffDescription: string;
  manualDescription: string;
  readyMessage: string;
  errorFallbackText: string;
  buildPrompt: (handoff: AgentSetupProgressHandoff | null) => string;
  beforePrompt?: ReactNode;
  companyId?: string | null;
  progressClient?: AgentSetupProgressClient;
  progressAccountId?: string;
  onAgentOAuthClientReceived?: (client: AgentSetupOAuthClientResult) => void;
  hasCredentials?: boolean;
  error?: string | null;
  manualFields: ReactNode;
}

/**
 * Shared agent-first setup shell for customer-owned OAuth connectors.
 * Manages live setup progress, automatic OAuth client retrieval (reloading
 * cleanly when the selected connection method changes), and the Advanced
 * manual-fields disclosure.
 */
export function OAuthAgentSetupShell({
  entry,
  method,
  purpose,
  testId,
  leadHeadline,
  handoffBody,
  manualBody,
  handoffDescription,
  manualDescription,
  readyMessage,
  errorFallbackText,
  buildPrompt,
  beforePrompt = null,
  companyId,
  progressClient,
  progressAccountId,
  onAgentOAuthClientReceived,
  hasCredentials = false,
  error = null,
  manualFields,
}: OAuthAgentSetupShellProps) {
  const [advancedOpen, setAdvancedOpen] = useState(hasCredentials || Boolean(error));
  const [agentClientReady, setAgentClientReady] = useState(false);
  const [agentClientError, setAgentClientError] = useState<string | null>(null);
  const [agentClientRetryNonce, setAgentClientRetryNonce] = useState(0);
  const loadedClientRevision = useRef<string | null>(null);

  const agentProgress = useAgentSetupProgress({
    companyId,
    purpose,
    subjectId: entry.slug,
    enabled: Boolean(companyId),
    ...(progressClient ? { client: progressClient } : {}),
    ...(progressAccountId ? { accountId: progressAccountId } : {}),
  });

  const promptReady = !companyId || Boolean(agentProgress.handoff) || Boolean(agentProgress.error);

  useEffect(() => {
    if (hasCredentials) setAdvancedOpen(true);
  }, [hasCredentials]);

  useEffect(() => {
    if (error) setAdvancedOpen(true);
  }, [error]);

  const progressId = agentProgress.progress?.id ?? null;
  const progressHasOAuthClient = agentProgress.progress?.hasOAuthClient === true;
  const progressUpdatedAt = agentProgress.progress?.updatedAt ?? null;
  const fetchClient = progressClient?.getOAuthClient ?? agentSetupProgressApi.getOAuthClient;
  const methodKey = method.key;

  useEffect(() => {
    if (!progressId || !progressHasOAuthClient) {
      setAgentClientReady(false);
      return;
    }
    const revisionKey = `${progressId}:${methodKey}:${progressUpdatedAt ?? ""}`;
    if (loadedClientRevision.current === revisionKey) return;
    let cancelled = false;
    let retryTimer: ReturnType<typeof setTimeout> | null = null;
    const MAX_AUTO_RETRIES = 2;
    setAgentClientError(null);
    setAgentClientReady(false);

    const attemptLoad = (attempt: number) => {
      fetchClient(progressId).then(
        (result) => {
          if (cancelled) return;
          loadedClientRevision.current = revisionKey;
          setAgentClientError(null);
          setAgentClientReady(true);
          onAgentOAuthClientReceived?.(result);
        },
        () => {
          if (cancelled) return;
          if (attempt < MAX_AUTO_RETRIES) {
            retryTimer = setTimeout(() => attemptLoad(attempt + 1), 250 * (attempt + 1));
            return;
          }
          setAgentClientError("Paperclip received your agent's OAuth client, but couldn't load it.");
          setAdvancedOpen(true);
        },
      );
    };

    attemptLoad(0);
    return () => {
      cancelled = true;
      if (retryTimer !== null) clearTimeout(retryTimer);
    };
  }, [
    progressId,
    progressHasOAuthClient,
    progressUpdatedAt,
    methodKey,
    fetchClient,
    onAgentOAuthClientReceived,
    agentClientRetryNonce,
  ]);

  const prompt = useMemo(() => buildPrompt(agentProgress.handoff), [buildPrompt, agentProgress.handoff]);

  return (
    <div className="space-y-5" data-testid={testId}>
      {beforePrompt}

      <div className="space-y-3">
        <p className="text-sm text-muted-foreground">
          <span className="text-foreground">{leadHeadline}</span>{" "}
          Paste this prompt into an agent such as Claude Code, Codex, or ChatGPT.
          {agentProgress.handoff ? handoffBody : manualBody}
        </p>

        {agentProgress.error ? (
          <InlineBanner tone="warning" title="Live progress isn’t available">
            {agentProgress.error} The prompt still works; your agent just won’t show its steps here.{" "}
            <Button type="button" variant="outline" size="sm" className="ml-1" onClick={agentProgress.renew}>
              Try again
            </Button>
          </InlineBanner>
        ) : null}

        {promptReady ? (
          <AgentSetupPrompt
            prompt={prompt}
            label="Set it up with your agent"
            title={`Set up ${entry.name} with your agent`}
            description={agentProgress.handoff ? handoffDescription : manualDescription}
            side="bottom"
          />
        ) : (
          <p className="flex items-center gap-2 text-sm text-muted-foreground">
            <Loader2 className="h-4 w-4 animate-spin" /> Preparing the prompt…
          </p>
        )}

        {agentProgress.handoff ? (
          <AgentSetupProgressPanel
            progress={agentProgress.progress}
            subject={entry.name}
            expired={agentProgress.expired}
            onRenew={agentProgress.renew}
            refreshError={agentProgress.refreshError}
            onRetryRefresh={agentProgress.retryRefresh}
          />
        ) : null}

        {agentClientReady ? (
          <p role="status" className="text-sm text-foreground" data-testid="agent-oauth-client-ready">
            {readyMessage}
          </p>
        ) : null}

        {agentClientError ? (
          <InlineBanner
            tone="warning"
            actions={
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => setAgentClientRetryNonce((count) => count + 1)}
              >
                Try again
              </Button>
            }
          >
            {agentClientError} {errorFallbackText}
          </InlineBanner>
        ) : null}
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

export interface CustomerOAuthAgentSetupProps {
  entry: AppDefinition;
  method: ConnectionMethodDef;
  callbackUrl: string | null;
  /** Company ID used to create the live setup checklist; omit to disable live progress. */
  companyId?: string | null;
  progressClient?: AgentSetupProgressClient;
  /** Signed-in account for checklist isolation; stories and tests pass it, the app reads the session. */
  progressAccountId?: string;
  /** Called once the external agent submits OAuth client credentials directly to Paperclip. */
  onAgentOAuthClientReceived?: (client: AgentSetupOAuthClientResult) => void;
  /** Opens Advanced automatically when credentials are already filled (e.g. reconnect/resume). */
  hasCredentials?: boolean;
  /** Reopens Advanced whenever a connection or OAuth error needs attention. */
  error?: string | null;
  /** Manual OAuth client form rendered inside the Advanced disclosure. */
  manualFields: ReactNode;
}

/**
 * Agent-first setup for customer-owned OAuth connectors.
 * Leads with the copy-paste agent prompt and live progress checklist driven
 * from connector definition metadata, tucking manual OAuth client fields under
 * Advanced.
 */
export function CustomerOAuthAgentSetup({
  entry,
  method,
  callbackUrl,
  ...rest
}: CustomerOAuthAgentSetupProps) {
  const buildPrompt = useMemo(
    () => (handoff: AgentSetupProgressHandoff | null) =>
      buildCustomerOAuthAgentSetupPrompt({ entry, method, callbackUrl, handoff }),
    [entry, method, callbackUrl],
  );

  return (
    <OAuthAgentSetupShell
      entry={entry}
      method={method}
      purpose="oauth_connection"
      testId="customer-oauth-agent-setup"
      leadHeadline={`Have your agent set up an OAuth app for ${entry.name}.`}
      handoffBody=" It will configure the developer app, report live progress here, and send the OAuth client back to Paperclip automatically."
      manualBody=" It will help register Paperclip’s callback URL and give you the OAuth client credentials to paste under Advanced."
      handoffDescription={`Paste this into your agent to set up an OAuth app for ${entry.name}. It includes a short-lived link for this setup, so don’t share it.`}
      manualDescription={`Paste this into your agent to set up an OAuth app for ${entry.name}, then paste the OAuth client credentials under Advanced.`}
      readyMessage={`Your agent configured the ${entry.name} OAuth client. Click Continue to sign in.`}
      errorFallbackText="Try again, or paste the OAuth client credentials under Advanced."
      buildPrompt={buildPrompt}
      {...rest}
    />
  );
}
