import { useEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { ChevronRight, ExternalLink, Eye, EyeOff, KeyRound, Loader2, Upload, X } from "lucide-react";
import type {
  AgentSetupGitHubAppResult,
  AgentSetupProgressHandoff,
} from "@paperclipai/shared";
import { agentSetupProgressApi } from "@/api/agentSetupProgress";
import { AgentSetupPrompt } from "@/components/AgentSetupPrompt";
import {
  AgentSetupProgressPanel,
  agentSetupProgressInstructions,
  useAgentSetupProgress,
  type AgentSetupStep,
} from "@/components/AgentSetupProgress";
import { InlineBanner } from "@/components/InlineBanner";
import { Button } from "@/components/ui/button";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";

export const GITHUB_APP_AGENT_SETUP_STEPS: AgentSetupStep[] = [
  { key: "check-github", title: "Open GitHub App settings" },
  { key: "create-app", title: "Create GitHub App with least-privilege permissions" },
  { key: "install-app", title: "Install App on target repositories" },
  { key: "generate-key", title: "Generate and download .pem private key" },
  { key: "send-credentials", title: "Send App ID and private key to Paperclip" },
];

export function buildGitHubAppAgentSetupPrompt({
  handoff = null,
}: {
  handoff?: AgentSetupProgressHandoff | null;
}): string {
  const progressInstructions = handoff
    ? agentSetupProgressInstructions(handoff, GITHUB_APP_AGENT_SETUP_STEPS)
    : null;

  const deliveryStep = handoff?.urls.githubApp
    ? [
        "5. Send the GitHub App ID, Installation ID (if single installation), and PEM private key directly to Paperclip (never print the private key in chat or in the finish summary):",
        `   curl -sS -X POST ${handoff.urls.githubApp} -H "Authorization: Bearer ${handoff.token}" -H "Content-Type: application/json" -d '{"appId":"<APP_ID>","installationId":"<INSTALLATION_ID>","privateKey":"<PEM_PRIVATE_KEY>"}'`,
        "   Then mark send-credentials done and call finish with a short non-secret summary (App name, App ID, installed repos) so I can click Connect.",
      ].join("\n")
    : "5. Give me the numeric App ID, optional Installation ID, and .pem private key file so I can paste/upload them under Advanced and click Connect.";

  const lines: string[] = [
    "Set up a dedicated GitHub App (Bot identity) so my Paperclip agent can propose Draft PRs under its own bot account instead of my personal GitHub credentials.",
    "",
    "How to work with me:",
    "- Use your browser (built-in browser, Playwright, Chrome/CDP, etc.) to do the entire setup on GitHub for me. Ask me only to sign in / complete 2FA or confirm which organization and repositories to install the App on.",
    "- Pick clean defaults (for example, name the App 'Paperclip Support Bot' or ask me if I prefer another name, set Homepage URL to https://paperclip.ing, and leave Webhook unchecked/inactive).",
    "- Never ask me to paste private keys or tokens into chat, and never include the .pem private key in your reply.",
    "- Always end each turn with the single next step I need to take if you are waiting on me.",
    ...(progressInstructions ? ["", progressInstructions] : []),
    "",
    "Required GitHub App permissions (least-privilege for low-trust Draft PRs):",
    "- Repository permissions -> Contents: Read and write",
    "- Repository permissions -> Pull requests: Read and write",
    "- Repository permissions -> Metadata: Read-only (required by GitHub)",
    "- Repository permissions -> Workflows: No access (keep OFF so GitHub itself blocks .github/workflows/** changes)",
    "- Webhook: Uncheck 'Active' (not required for this tool connection)",
    "",
    "Steps:",
    "1. Open https://github.com/settings/apps/new (or the target organization's Settings -> Developer settings -> GitHub Apps -> New GitHub App) in your browser.",
    "2. Create the GitHub App with the exact permissions above and note its numeric App ID from the General settings page.",
    "3. Under 'Install App', install the App ONLY on the specific repositories this agent should access (note the numeric Installation ID from the installation URL if installing on one account/org).",
    "4. Back on the App's General settings page, click 'Generate a private key' to download the .pem file.",
    deliveryStep,
    "6. Optional defense-in-depth reminder: remind me to keep a GitHub branch protection rule or ruleset on master/main requiring human or CODEOWNER review (without adding this bot to the bypass list), so GitHub itself blocks the bot from merging its own PRs.",
  ];

  return lines.join("\n");
}

export interface GitHubAppAgentSetupProps {
  companyId: string | null;
  appId: string;
  installationId: string;
  privateKey: string;
  onAppIdChange: (value: string) => void;
  onInstallationIdChange: (value: string) => void;
  onPrivateKeyChange: (value: string) => void;
  error?: string | null;
  submitting: boolean;
  canSubmit: boolean;
  defaults?: ReactNode;
  onBack: () => void;
  onSubmit: () => void;
}

export function GitHubAppAgentSetup({
  companyId,
  appId,
  installationId,
  privateKey,
  onAppIdChange,
  onInstallationIdChange,
  onPrivateKeyChange,
  error,
  submitting,
  canSubmit,
  defaults,
  onBack,
  onSubmit,
}: GitHubAppAgentSetupProps) {
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [showPrivateKey, setShowPrivateKey] = useState(false);
  const [editingPrivateKey, setEditingPrivateKey] = useState(false);
  const [agentCredentialsReady, setAgentCredentialsReady] = useState(false);
  const [agentCredentialsError, setAgentCredentialsError] = useState<string | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const loadedRevision = useRef<string | null>(null);

  const agentProgress = useAgentSetupProgress({
    companyId,
    purpose: "github_app_connection",
    enabled: Boolean(companyId),
  });

  const progressId = agentProgress.handoff?.progress.id ?? null;
  const progressHasGitHubApp = Boolean(agentProgress.progress?.hasGitHubApp);
  const progressUpdatedAt = agentProgress.progress?.updatedAt ?? null;

  useEffect(() => {
    if (error) setAdvancedOpen(true);
  }, [error]);

  useEffect(() => {
    if (!progressId || !progressHasGitHubApp) return;
    const revisionKey = `${progressId}:${progressUpdatedAt ?? ""}`;
    if (loadedRevision.current === revisionKey) return;
    let cancelled = false;
    void agentSetupProgressApi.getGitHubApp(progressId).then(
      (result: AgentSetupGitHubAppResult) => {
        if (cancelled) return;
        loadedRevision.current = revisionKey;
        setAgentCredentialsError(null);
        setAgentCredentialsReady(true);
        setEditingPrivateKey(false);
        setShowPrivateKey(false);
        onAppIdChange(result.appId);
        onInstallationIdChange(result.installationId ?? "");
        onPrivateKeyChange(result.privateKey);
      },
      () => {
        if (cancelled) return;
        setAgentCredentialsError("Paperclip received your agent's GitHub App credentials, but couldn't load them.");
        setAdvancedOpen(true);
      },
    );
    return () => {
      cancelled = true;
    };
  }, [progressId, progressHasGitHubApp, progressUpdatedAt, onAppIdChange, onInstallationIdChange, onPrivateKeyChange]);

  const prompt = useMemo(
    () => buildGitHubAppAgentSetupPrompt({ handoff: agentProgress.handoff }),
    [agentProgress.handoff],
  );

  const promptReady = Boolean(agentProgress.handoff || agentProgress.error || !companyId);

  const handlePemFile = async (file: File | undefined) => {
    if (!file) return;
    const text = await file.text();
    onPrivateKeyChange(text.trim());
  };

  return (
    <div className="mx-auto max-w-xl space-y-5" data-testid="github-app-agent-setup">
      <div className="rounded-xl border border-border bg-card p-6 space-y-5">
        <div>
          <div className="flex items-center justify-between gap-2">
            <h2 className="text-lg font-semibold text-foreground">GitHub App (Bot identity)</h2>
            <a
              href="https://github.com/settings/apps/new"
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex items-center gap-1 text-xs text-muted-foreground underline underline-offset-2 hover:text-foreground"
            >
              GitHub App settings
              <ExternalLink className="h-3 w-3" />
            </a>
          </div>
          <p className="mt-1.5 text-sm text-muted-foreground">
            Give an agent its own GitHub bot identity (<code className="text-xs">my-bot[bot]</code>) instead of your personal account, so GitHub branch protection blocks it from merging its own PRs.
          </p>
        </div>

        <div className="space-y-3">
          <p className="text-sm text-muted-foreground">
            <span className="text-foreground">Have your desktop agent create and wire this GitHub App for you.</span>{" "}
            Paste this prompt into an agent such as Claude Code, Codex, or Antigravity.
            {agentProgress.handoff
              ? " It will create the least-privilege App on GitHub, report live progress here, and send the App ID and private key back to Paperclip automatically."
              : " It will walk through creating the App and give you the App ID and .pem key to paste under Advanced."}
          </p>

          {agentProgress.error ? (
            <InlineBanner tone="warning" title="Live progress isn’t available">
              {agentProgress.error} The prompt still works; your agent just won’t send credentials automatically.{" "}
              <Button type="button" variant="outline" size="sm" className="ml-1" onClick={agentProgress.renew}>
                Try again
              </Button>
            </InlineBanner>
          ) : null}

          {promptReady ? (
            <AgentSetupPrompt
              prompt={prompt}
              label="Set it up with your agent"
              title="Set up GitHub App (Bot identity) with your agent"
              description={
                agentProgress.handoff
                  ? "Paste this into your desktop agent. It includes a short-lived link that lets your agent send the GitHub App credentials straight back to Paperclip, so don’t share it."
                  : "Paste this into your desktop agent, then enter the App ID and .pem key under Advanced."
              }
              side="bottom"
            />
          ) : (
            <p className="flex items-center gap-2 text-sm text-muted-foreground">
              <Loader2 className="h-4 w-4 animate-spin" /> Preparing the setup prompt…
            </p>
          )}

          {agentProgress.handoff ? (
            <AgentSetupProgressPanel
              progress={agentProgress.progress}
              subject="GitHub App"
              expired={agentProgress.expired}
              onRenew={agentProgress.renew}
              refreshError={agentProgress.refreshError}
              onRetryRefresh={agentProgress.retryRefresh}
            />
          ) : null}

          {agentCredentialsReady ? (
            <InlineBanner tone="info" data-testid="agent-github-app-ready">
              Your agent sent the GitHub App credentials (App ID {appId}). Choose the owning agent below and click Connect.
            </InlineBanner>
          ) : null}

          {agentCredentialsError ? (
            <InlineBanner tone="warning">{agentCredentialsError}</InlineBanner>
          ) : null}
        </div>

        <Collapsible open={advancedOpen} onOpenChange={setAdvancedOpen}>
          <CollapsibleTrigger asChild>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="-ml-2 h-auto px-2 py-1 text-xs text-muted-foreground hover:text-foreground"
              data-testid="github-app-advanced-toggle"
            >
              <ChevronRight className={`mr-1 h-3.5 w-3.5 transition-transform ${advancedOpen ? "rotate-90" : ""}`} />
              Advanced — enter App ID &amp; private key manually
            </Button>
          </CollapsibleTrigger>
          <CollapsibleContent className="mt-3 space-y-4 border-t border-border pt-4">
            <div>
              <label htmlFor="github-app-id" className="text-sm font-medium text-foreground">
                GitHub App ID
              </label>
              <Input
                id="github-app-id"
                value={appId}
                onChange={(event) => onAppIdChange(event.target.value)}
                placeholder="123456"
                maxLength={20}
                className="mt-1.5 h-10 font-mono"
              />
              <p className="mt-1.5 text-xs text-muted-foreground">
                Numeric App ID from your GitHub App settings page (not the Client ID or Installation ID).
              </p>
            </div>

            <div>
              <label htmlFor="github-app-installation-id" className="text-sm font-medium text-foreground">
                Installation ID (optional)
              </label>
              <Input
                id="github-app-installation-id"
                value={installationId}
                onChange={(event) => onInstallationIdChange(event.target.value)}
                placeholder="12345678"
                maxLength={20}
                className="mt-1.5 h-10 font-mono"
              />
              <p className="mt-1.5 text-xs text-muted-foreground">
                Leave blank to auto-resolve the installation for each target repository, or pin a specific installation ID.
              </p>
            </div>

            <div>
              <div className="flex items-center justify-between gap-2">
                <label htmlFor="github-app-private-key" className="text-sm font-medium text-foreground">
                  GitHub App Private Key (PEM)
                </label>
                <div className="flex items-center gap-1.5">
                  {privateKey.trim() ? (
                    <>
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        className="h-7 px-2 text-xs text-muted-foreground"
                        aria-label={showPrivateKey ? "Hide private key" : "Show private key"}
                        onClick={() => setShowPrivateKey((prev) => !prev)}
                      >
                        {showPrivateKey ? <EyeOff className="mr-1 h-3 w-3" /> : <Eye className="mr-1 h-3 w-3" />}
                        {showPrivateKey ? "Hide" : "Show"}
                      </Button>
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        className="h-7 px-2 text-xs text-muted-foreground"
                        aria-label="Clear private key"
                        onClick={() => {
                          setShowPrivateKey(false);
                          setEditingPrivateKey(false);
                          onPrivateKeyChange("");
                        }}
                      >
                        <X className="mr-1 h-3 w-3" />
                        Clear
                      </Button>
                    </>
                  ) : null}
                  <input
                    ref={fileInputRef}
                    type="file"
                    accept=".pem,application/x-pem-file,text/plain"
                    className="hidden"
                    onChange={(event) => {
                      setShowPrivateKey(false);
                      setEditingPrivateKey(false);
                      void handlePemFile(event.target.files?.[0]);
                      event.target.value = "";
                    }}
                  />
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    className="h-7 text-xs"
                    onClick={() => fileInputRef.current?.click()}
                  >
                    <Upload className="mr-1.5 h-3 w-3" />
                    Load .pem file
                  </Button>
                </div>
              </div>
              {privateKey.trim() && !showPrivateKey && !editingPrivateKey ? (
                <div className="mt-1.5 flex h-24 items-center gap-2 rounded-md border border-input bg-muted/40 px-3 text-xs">
                  <KeyRound className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                  <input
                    id="github-app-private-key"
                    type="password"
                    readOnly
                    value="••••••••••••••••••••••••••••••••"
                    aria-label="GitHub App Private Key (PEM)"
                    className="w-full bg-transparent font-mono text-xs text-foreground outline-none"
                  />
                  <span className="shrink-0 text-xs text-muted-foreground">
                    PEM key loaded
                  </span>
                </div>
              ) : (
                <Textarea
                  id="github-app-private-key"
                  value={privateKey}
                  onFocus={() => setEditingPrivateKey(true)}
                  onBlur={() => setEditingPrivateKey(false)}
                  onChange={(event) => onPrivateKeyChange(event.target.value)}
                  placeholder={"Paste PEM private key or click Load .pem file"}
                  autoComplete="off"
                  spellCheck={false}
                  style={
                    showPrivateKey
                      ? undefined
                      : ({ WebkitTextSecurity: "disc" } as CSSProperties)
                  }
                  className="mt-1.5 h-24 resize-none font-mono text-xs"
                />
              )}
              <p className="mt-1.5 text-xs text-muted-foreground">
                Stored encrypted in the Paperclip vault. Paperclip mints short-lived 1-hour installation tokens server-side and never exposes the key or raw tokens to low-trust sandboxes.
              </p>
            </div>
          </CollapsibleContent>
        </Collapsible>

        {error ? <InlineBanner tone="danger">{error}</InlineBanner> : null}

        {defaults}

        <div className="flex items-center justify-between gap-3 pt-1">
          <Button type="button" variant="ghost" onClick={onBack} disabled={submitting}>
            Back
          </Button>
          <Button
            type="button"
            disabled={submitting || !canSubmit}
            onClick={onSubmit}
          >
            {submitting ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : null}
            Connect
          </Button>
        </div>
      </div>
    </div>
  );
}
