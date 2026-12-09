import { useAuthorizationWindow } from "@/hooks/useAuthorizationWindow";
import { useQueryView } from "@/components/QueryView";
import { useEffect, useRef, useState, type ComponentProps } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowRight, Loader2 } from "lucide-react";
import { slackRegistrationErrorMessage } from "@paperclipai/shared";
import { bindAccount } from "@/lib/account-scope";
import { chatEndpointsApi } from "@/api/chatEndpoints";
import { AgentAvatar, type AvatarAgent } from "@/components/AgentAvatar";
import { AgentCharacter } from "@/components/AgentCharacter";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Checkbox } from "@/components/ui/checkbox";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { SetupWizardFooter } from "@/components/SetupWizard";
import type { OwnSlackAppSetup } from "./OwnSlackAppSetup";
import { sanitizedSetupErrorMessage } from "../chat-setup-error";
import { ANALYTICS_MASK_CLASS } from "@/lib/analytics/privacy";
import { cn } from "@/lib/utils";

export function ManagedSlackSetup({ endpoint, agent, disabled, saveDetails, onSaved, onBusy, onSaveExit, autoStart = false, reconnect = false }: ComponentProps<typeof OwnSlackAppSetup> & { agent?: AvatarAgent | null; autoStart?: boolean; reconnect?: boolean }) {
  const client = useQueryClient();
  const choices = useQuery({ queryKey: ["slack-managed-workspaces", endpoint.companyId], queryFn: () => chatEndpointsApi.slackSetupOptions(endpoint.companyId) });
  const choicesView = useQueryView(choices);
  const [selectedGrant, setSelectedGrant] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [authorizationRequested, setAuthorizationRequested] = useState(false);
  const [confirmed, setConfirmed] = useState(false);
  const inFlight = useRef(false);
  const requestId = useRef(crypto.randomUUID());
  const registration = endpoint.setup?.slackRegistration;
  const started = Boolean(registration);
  const workspaces = choices.data?.workspaces ?? [];
  const grantId = registration?.managerGrantId ?? selectedGrant ?? (workspaces.length === 1 ? workspaces[0]!.grantId : null);
  const needsAuthorization = authorizationRequested || !grantId || endpoint.setup?.slackManagerError === "slack_manager_reauthorize" || registration?.errorCode === "slack_manager_reauthorize" || Boolean(grantId && !workspaces.some(workspace => workspace.grantId === grantId));
  const reconnectWorkspace = needsAuthorization && (started || Boolean(error) || endpoint.setup?.slackManagerError === "slack_manager_reauthorize");
  const uncertain = registration?.status === "uncertain";
  const creating = registration?.status === "creating";
  const authorizationWindow = useAuthorizationWindow();
  useEffect(() => {
    if (!authorizationRequested || busy) return;
    let disposed = false;
    let refreshing = false;
    const account = bindAccount(client);
    const refresh = async (returnedFromProvider = false) => {
      if (refreshing || !account.isCurrentScope()) return;
      refreshing = true;
      try {
        const [options, saved] = await Promise.all([choices.refetch(), chatEndpointsApi.get(endpoint.id)]);
        if (disposed || !account.isCurrentScope()) return;
        if (options.isError) throw options.error;
        onSaved(saved);
        const hasAuthorizedWorkspace = Boolean(options.data?.workspaces.length)
          && !saved.setup?.slackManagerError
          && saved.setup?.slackRegistration?.errorCode !== "slack_manager_reauthorize";
        // A focus event alone does not mean a blocked sign-in was completed.
        if (!returnedFromProvider && !hasAuthorizedWorkspace) return;
        setAuthorizationRequested(false);
        setError(null);
        authorizationWindow.cancel();
      } catch (failure) {
        if (!disposed && account.isCurrentScope()) setError(sanitizedSetupErrorMessage(failure, {}));
      } finally { refreshing = false; }
    };
    const observeReturn = () => {
      const popup = authorizationWindow.windowRef.current;
      if (!popup) return;
      if (popup.closed) { void refresh(); return; }
      try {
        const url = new URL(popup.location.href);
        if (url.origin === window.location.origin && url.pathname.endsWith("/apps/chat/connect")
          && url.searchParams.get("resume") === endpoint.id) void refresh(true);
      } catch { /* The sign-in window is still at the provider. */ }
    };
    // Focus also covers the native fallback link, which has no window handle.
    const onFocus = () => {
      if (authorizationWindow.windowRef.current) observeReturn();
      else void refresh();
    };
    const timer = window.setInterval(observeReturn, 1_500);
    window.addEventListener("focus", onFocus);
    return () => { disposed = true; window.clearInterval(timer); window.removeEventListener("focus", onFocus); };
  }, [authorizationRequested, busy, client, endpoint.id, choices.refetch, onSaved, authorizationWindow.cancel, authorizationWindow.windowRef]);
  const autoStarted = useRef(false);
  async function run(action: () => Promise<void>) {
    if (inFlight.current) return;
    autoStarted.current = true;
    inFlight.current = true; setBusy(true); onBusy(true); setError(null);
    try { await action(); }
    catch (failure) { authorizationWindow.cancel(); setError(sanitizedSetupErrorMessage(failure, {})); await Promise.allSettled([choices.refetch(), chatEndpointsApi.get(endpoint.id).then(onSaved)]); }
    finally { inFlight.current = false; setBusy(false); onBusy(false); }
  }
  async function authorize() {
    authorizationWindow.reserve();
    setAuthorizationRequested(true);
    const authorization = await chatEndpointsApi.authorizeSlackManager(endpoint.id);
    await authorizationWindow.open(authorization);
  }
  async function connect() {
    if (needsAuthorization || !grantId) {
      await authorize(); return;
    }
    if (!started) await saveDetails();
    if (confirmed || registration?.status === "failed") requestId.current = crypto.randomUUID();
    const input = { requestId: requestId.current, grantId, ...(reconnect ? { reconnect: true } : {}), ...(confirmed ? { confirmedNoAppCreated: true } : {}) };
    setConfirmed(false);
    const result = await chatEndpointsApi.provisionManagedSlack(endpoint.id, input);
    await choices.refetch();
    onSaved(await chatEndpointsApi.get(endpoint.id));
    if (result.authorization) await authorizationWindow.open(result.authorization);
    else authorizationWindow.cancel();
  }
  useEffect(() => {
    // Only fresh setup with no saved workspace can auto-start OAuth. When at
    // least one workspace is already connected, consume auto-start and pause so
    // the user can confirm the target workspace or choose "Connect another
    // Slack workspace" without a later refresh re-triggering OAuth. Declines,
    // errors, uncertain creation, and saved registration recovery also require
    // an explicit action and never recreate an app or re-open OAuth.
    if (!autoStart || autoStarted.current || disabled || !choices.data?.managedAvailable
      || choices.isFetching || (choicesView.kind === "error") || started || endpoint.setup?.slackManagerError
      || busy || Boolean(error) || authorizationRequested) return;
    autoStarted.current = true;
    if (workspaces.length > 0) return;
    void run(connect);
  });
  const setupError = (code: string) => code === "slack_manifest_update_pending"
    ? "Your app was created. Retry to finish its configuration."
    : code === "slack_creation_uncertain" ? "Slack may have created your app. Check Slack app settings before trying again."
    : slackRegistrationErrorMessage(code);
  const message = error ?? (endpoint.setup?.slackManagerError ? setupError(endpoint.setup.slackManagerError) : null) ?? ((choicesView.kind === "error") ? "Couldn't load your Slack workspaces. Try again." : registration?.errorCode ? setupError(registration.errorCode) : null);
  const resolvedAgent = agent ?? { id: endpoint.assignedAgentId, name: endpoint.assignedAgentName };
  const connectingLabel = busy
    ? needsAuthorization
      ? "Opening Slack"
      : "Connecting"
    : creating
      ? "Setting up your Slack app"
      : "Loading Slack";
  return <div className="space-y-5">
    {authorizationWindow.fallback}
    {message && <p role="alert" className="text-sm text-destructive">{message}</p>}
    {busy || choices.isPending || creating ? <Card
        role="status"
        aria-live="polite"
        className="relative mx-auto flex w-full max-w-md flex-col items-center gap-6 overflow-hidden px-8 py-10 text-center"
      >
        <span aria-hidden="true" className="slack-connecting-sheen" />
        <span aria-hidden="true" className="slack-connecting-glow" />
        <div className="relative flex items-center justify-center gap-3">
          <div className="relative">
            <span aria-hidden="true" className="slack-connecting-ring" />
            <div className={cn("relative flex size-16 items-center justify-center rounded-2xl border border-border bg-muted/40", ANALYTICS_MASK_CLASS)}>
              <AgentCharacter
                agent={resolvedAgent}
                size={64}
                state="loading"
                followCursor={false}
                followRotation={false}
                className="size-14"
              />
            </div>
          </div>
          <div aria-hidden="true" className="slack-connecting-track">
            <span className="slack-connecting-rail" />
            <span className="slack-connecting-beam" />
            <span className="relative flex items-center gap-2">
              <span className="slack-connecting-dot" />
              <span className="slack-connecting-dot slack-connecting-dot-2" />
              <span className="slack-connecting-dot slack-connecting-dot-3" />
            </span>
          </div>
          <div className="relative">
            <span aria-hidden="true" className="slack-connecting-ring slack-connecting-ring-delayed" />
            <div className="relative flex size-16 items-center justify-center rounded-2xl border border-border bg-muted/40">
              <img src="/brands/apps/slack.svg" alt="" aria-hidden="true" className="size-9" />
            </div>
          </div>
        </div>
        <div className="relative w-full min-w-0 space-y-2">
          <h2 className="text-xl font-semibold tracking-tight">
            <span className="shimmer-text">{connectingLabel}</span>
            <span aria-hidden="true" className="inline-flex">
              <span className="slack-connecting-ellipsis-dot">.</span>
              <span className="slack-connecting-ellipsis-dot slack-connecting-ellipsis-dot-2">.</span>
              <span className="slack-connecting-ellipsis-dot slack-connecting-ellipsis-dot-3">.</span>
            </span>
          </h2>
          <p className="text-xs text-muted-foreground">Please don&apos;t close this window</p>
        </div>
      </Card>
      : !choices.data?.managedAvailable ? <p className="text-sm">Managed Slack setup is unavailable. Try again later.</p>
      : reconnectWorkspace || workspaces.length === 0 ? null : <Card className="mx-auto flex w-full max-w-md flex-col items-center gap-6 px-8 py-10 text-center">
        <div className="flex items-center justify-center gap-4">
          <div className={cn("flex size-16 items-center justify-center rounded-2xl border border-border bg-muted/40", ANALYTICS_MASK_CLASS)}>
            <AgentAvatar agent={resolvedAgent} size={48} />
          </div>
          <ArrowRight aria-hidden="true" className="size-5 shrink-0 text-muted-foreground" />
          <div className="flex size-16 items-center justify-center rounded-2xl border border-border bg-muted/40">
            <img src="/brands/apps/slack.svg" alt="" aria-hidden="true" className="size-9" />
          </div>
        </div>
        {workspaces.length === 1 && <div className="w-full min-w-0 space-y-2">
          <h2 className={cn("break-words text-xl font-semibold tracking-tight", ANALYTICS_MASK_CLASS)}>Add {endpoint.assignedAgentName} to {workspaces[0]!.workspaceName}</h2>
          {!started && <p className="text-sm text-muted-foreground">Not what you want?{" "}<Button variant="link" className="h-auto p-0 align-baseline font-medium" disabled={busy} onClick={() => void run(authorize)}>Pick another workspace</Button></p>}
        </div>}
        {workspaces.length > 1 && <div className="w-full min-w-0 space-y-3">
          <h2 className={cn("break-words text-xl font-semibold tracking-tight", ANALYTICS_MASK_CLASS)}>Add {endpoint.assignedAgentName} to Slack</h2>
          <Select value={grantId ?? ""} onValueChange={setSelectedGrant} disabled={busy || started}>
            <SelectTrigger className={cn("w-full", ANALYTICS_MASK_CLASS)} aria-label="Slack workspace"><SelectValue placeholder="Choose a Slack workspace" /></SelectTrigger>
            <SelectContent className={ANALYTICS_MASK_CLASS}>{workspaces.map(workspace => <SelectItem key={workspace.grantId} value={workspace.grantId}>{workspace.workspaceName}</SelectItem>)}</SelectContent>
          </Select>
          {!started && <p className="text-sm text-muted-foreground">Not what you want?{" "}<Button variant="link" className="h-auto p-0 align-baseline font-medium" disabled={busy} onClick={() => void run(authorize)}>Pick another workspace</Button></p>}
        </div>}
      </Card>}
    {uncertain && <div className="space-y-3 text-sm">
      <a className="underline underline-offset-4" href={registration?.managementUrl ?? "https://api.slack.com/apps"} target="_blank" rel="noopener noreferrer">Open Slack app settings</a>
      <label className="flex items-center gap-2"><Checkbox checked={confirmed} onCheckedChange={value => setConfirmed(value === true)} disabled={busy} />I checked Slack and no app was created. Create a new app.</label>
    </div>}
    <SetupWizardFooter onSaveExit={onSaveExit} disabled={busy}>
      {(choicesView.kind === "error") || !choices.isPending && !choices.data?.managedAvailable ? <Button disabled={busy || choices.isFetching} onClick={() => void choices.refetch()}>Retry</Button> : <Button disabled={busy || disabled || creating || choices.isPending || !choices.data?.managedAvailable || (workspaces.length > 1 && !grantId && !reconnectWorkspace) || (uncertain && !confirmed)} onClick={() => void run(connect)}>
        {busy && <Loader2 className="size-4 animate-spin" />}{reconnectWorkspace ? "Reconnect Slack workspace" : registration?.status === "credentials_saved" && registration.errorCode === "slack_configuration_incomplete" ? "Retry connecting" : registration?.appId ? "Continue in Slack" : "Continue"}
      </Button>}
    </SetupWizardFooter>
  </div>;
}
