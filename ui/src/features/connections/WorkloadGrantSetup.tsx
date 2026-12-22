import { useEffect, useRef, useState } from "react";
import { Loader2 } from "lucide-react";
import type {
  ConnectToolAppResult,
  CreateWorkloadGrantConnection,
  WorkloadGrantSetupResult,
  WorkloadGrantStatus,
} from "@paperclipai/shared";
import { toolsApi } from "@/api/tools";
import { ApiError } from "@/api/client";
import { describeError } from "@/api/errors";
import { InlineBanner } from "@/components/InlineBanner";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { copyTextToClipboard } from "@/lib/clipboard";

export interface WorkloadGrantClient {
  create(companyId: string, input: CreateWorkloadGrantConnection): Promise<WorkloadGrantSetupResult>;
  test(connectionId: string): Promise<ConnectToolAppResult>;
  status(connectionId: string): Promise<WorkloadGrantStatus>;
}

export const workloadGrantApiClient: WorkloadGrantClient = {
  create: (companyId, input) => toolsApi.createWorkloadGrant(companyId, input),
  test: (connectionId) => toolsApi.testWorkloadGrant(connectionId),
  status: (connectionId) => toolsApi.getWorkloadGrant(connectionId),
};

function draftStorageKey(companyId: string, applicationId: string | null | undefined, link: string) {
  return `paperclip.workload-grant-draft.v1:${companyId}:${applicationId ?? "new"}:${link}`;
}
function readDraftId(key: string): string | null {
  try { return sessionStorage.getItem(key); } catch { return null; }
}
function writeDraftId(key: string, connectionId: string | null) {
  try {
    if (connectionId) sessionStorage.setItem(key, connectionId);
    else sessionStorage.removeItem(key);
  } catch { return; }
}

export interface WorkloadGrantSetupProps {
  companyId: string;
  link: string;
  name?: string;
  applicationId?: string | null;
  client?: WorkloadGrantClient;
  initialStatus?: WorkloadGrantStatus | null;
  initialError?: string | null;
  onBack: () => void;
  onConnected: (result: ConnectToolAppResult) => void;
  onBusyChange?: (busy: boolean) => void;
  beforeFooter?: React.ReactNode;
}

export function WorkloadGrantSetup({
  companyId,
  link,
  name,
  applicationId,
  client = workloadGrantApiClient,
  initialStatus = null,
  initialError = null,
  onBack,
  onConnected,
  onBusyChange,
  beforeFooter,
}: WorkloadGrantSetupProps) {
  const [authorizationServer, setAuthorizationServer] = useState("");
  const [status, setStatus] = useState<WorkloadGrantStatus | null>(initialStatus);
  const [error, setError] = useState<string | null>(initialError);
  const [busy, setBusy] = useState<"creating" | "testing" | null>(null);
  const storageKey = draftStorageKey(companyId, applicationId, link);
  const [restoring, setRestoring] = useState(() => !initialStatus && Boolean(readDraftId(storageKey)));
  const [restoreFailed, setRestoreFailed] = useState(false);
  const [restoreAttempt, setRestoreAttempt] = useState(0);

  useEffect(() => {
    if (initialStatus) return;
    setRestoreFailed(false);
    const draftId = readDraftId(storageKey);
    if (!draftId) return;
    let cancelled = false;
    setRestoring(true);
    setError(null);
    client.status(draftId).then((restored) => {
      if (!cancelled) setStatus(restored);
    }, (caught: unknown) => {
      if (caught instanceof ApiError && (caught.status === 404 || caught.status === 422)) {
        writeDraftId(storageKey, null);
        return;
      }
      if (cancelled) return;
      setRestoreFailed(true);
      setError(describeError(caught, { action: "load your saved setup" }).body);
    }).finally(() => {
      if (!cancelled) setRestoring(false);
    });
    return () => { cancelled = true; };
  }, [client, initialStatus, storageKey, restoreAttempt]);

  useEffect(() => {
    onBusyChange?.(busy !== null);
    return () => onBusyChange?.(false);
  }, [busy, onBusyChange]);

  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  async function createDraft() {
    setBusy("creating");
    setError(null);
    try {
      const created = await client.create(companyId, {
        link,
        ...(name?.trim() ? { name: name.trim() } : {}),
        ...(authorizationServer.trim() ? { authorizationServer: authorizationServer.trim() } : {}),
        ...(applicationId ? { applicationId } : {}),
      });
      setStatus(created.workloadGrant);
      writeDraftId(storageKey, created.connectionId);
    } catch (caught) {
      setError(describeError(caught).body);
    } finally {
      setBusy(null);
    }
  }

  async function testConnection(connectionId: string) {
    setBusy("testing");
    setError(null);
    try {
      const result = await client.test(connectionId);
      writeDraftId(storageKey, null);
      if (mounted.current) onConnected(result);
    } catch (caught) {
      setError(describeError(caught).body);
    } finally {
      setBusy(null);
    }
  }

  function startOver() {
    writeDraftId(storageKey, null);
    setStatus(null);
    setRestoreFailed(false);
    setError(null);
  }

  const host = (() => {
    try { return new URL(link).host; } catch { return link; }
  })();

  return (
    <div className="space-y-5" data-testid="workload-grant-setup">
      <p className="text-xs text-muted-foreground">
        Each agent signs in as itself with a short-lived token from this company’s Paperclip identity. No keys or
        tokens are stored. Only shared connections can use workload identity.
      </p>

      {error ? <InlineBanner tone="warning" title="Workload identity didn’t work">{error}</InlineBanner> : null}

      {restoreFailed || (restoring && restoreAttempt > 0) ? null : !status ? (
        <Field
          id="workload-grant-authorization-server"
          label="Authorization server"
          hint={`Leave blank and Paperclip asks ${host} which authorization server it uses.`}
        >
          <Input
            id="workload-grant-authorization-server"
            value={authorizationServer}
            onChange={(event) => setAuthorizationServer(event.target.value)}
            placeholder="Found automatically"
            autoComplete="off"
            className="h-11 font-mono"
          />
        </Field>
      ) : (
        <div className="space-y-4">
          {status.issuerChanged ? (
            <InlineBanner tone="warning" title="This instance’s address changed">
              The issuer below no longer matches this Paperclip instance. Start over to set up workload identity with the new address.
            </InlineBanner>
          ) : null}
          <p className="text-sm text-foreground">
            In the authorization server at {status.authorizationServerIssuer}, add this Paperclip issuer as a trusted
            workload identity provider. These values aren’t secret.
          </p>
          {status.grantAdvertised ? null : (
            <p className="text-xs text-muted-foreground">
              This authorization server doesn’t list workload authorization grants yet. Some list them only after an
              issuer is registered. Test connection shows whether it accepts them.
            </p>
          )}
          <CopyField label="Issuer" value={status.issuer} />
          <CopyField label="Key set (JWKS) URL" value={status.jwksUri} />
          <CopyField label="Audience" value={status.authorizationServerIssuer} />
          <p className="text-xs text-muted-foreground">
            Agents sign in as <span className="font-mono">{status.agentSubjectPrefix}&lt;agent id&gt;</span>. Setup and
            health checks sign in as <span className="font-mono">{status.connectionSubject}</span>.
          </p>
        </div>
      )}

      {beforeFooter}

      <div className="flex items-center justify-between pt-3">
        <div className="flex items-center gap-2">
          <Button variant="ghost" onClick={onBack} disabled={busy !== null}>Back</Button>
          {status || restoreFailed ? <Button variant="ghost" onClick={startOver} disabled={busy !== null}>Start over</Button> : null}
        </div>
        {restoreFailed ? (
          <Button onClick={() => setRestoreAttempt((attempt) => attempt + 1)}>Try again</Button>
        ) : !status ? (
          <Button onClick={() => void createDraft()} disabled={busy !== null || restoring}>
            {busy === "creating" && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
            {busy === "creating" ? "Finding server…" : "Continue"}
          </Button>
        ) : (
          <Button onClick={() => void testConnection(status.connectionId)} disabled={busy !== null || status.issuerChanged}>
            {busy === "testing" && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
            {busy === "testing" ? "Testing…" : "Test connection"}
          </Button>
        )}
      </div>
    </div>
  );
}

function Field({ id, label, hint, children }: { id: string; label: string; hint?: string; children: React.ReactNode }) {
  return (
    <div>
      <label className="text-sm font-medium text-foreground" htmlFor={id}>{label}</label>
      <div className="mt-2">{children}</div>
      {hint ? <p className="mt-2 text-xs text-muted-foreground">{hint}</p> : null}
    </div>
  );
}

function CopyField({ label, value }: { label: string; value: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <div>
      <div className="flex items-center justify-between">
        <span className="text-sm font-medium text-foreground">{label}</span>
        <Button
          type="button"
          variant="outline"
          size="sm"
          onClick={async () => {
            await copyTextToClipboard(value).then(() => setCopied(true), () => setCopied(false));
          }}
        >
          {copied ? "Copied" : "Copy"}
        </Button>
      </div>
      <Input readOnly value={value} aria-label={label} className="mt-2 h-11 font-mono text-xs" />
    </div>
  );
}
