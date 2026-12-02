import { useEffect, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import type { AiManagedConnectionSummary, AiProvider } from "@paperclipai/shared";
import { aiConnectionsApi } from "@/api/ai-connections";
import { toolsApi } from "@/api/tools";
import { describeError } from "@/api/errors";
import { ANALYTICS_MASK_CLASS } from "@/lib/analytics/privacy";
import { Button } from "@/components/ui/button";
import { QueryErrorState, useQueryView } from "@/components/QueryView";
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription,
  AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from "@/components/ui/alert-dialog";

export function SubscriptionRecovery(props: {
  companyId: string;
  provider: AiProvider;
  grantId?: string | null;
  disabled: boolean;
  onChoose: (account: AiManagedConnectionSummary | null) => void;
  onChangeProvider: () => void;
}) {
  const client = useQueryClient();
  const mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  const accounts = useQuery({ queryKey: ["ai-connections", props.companyId],
    queryFn: () => aiConnectionsApi.list(props.companyId) });
  const accountsView = useQueryView(accounts);
  const own = accounts.data?.connections.filter(account => account.companyId === props.companyId
    && account.provider === props.provider && account.method === "subscription" && account.ownership === "personal"
    && account.ownerUserId === accounts.data.currentUserId && account.status !== "revoked") ?? [];
  const current = props.grantId === undefined ? own.find(account => account.isDefault)
    : own.find(account => account.grantId === props.grantId);
  const [choosing, setChoosing] = useState(false);
  const [removing, setRemoving] = useState<AiManagedConnectionSummary | null>(null);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const busy = props.disabled || pending;
  async function remove() {
    if (!removing || busy) return;
    setPending(true);
    setError(null);
    try {
      await toolsApi.archiveConnection(removing.id);
      await Promise.all([
        client.invalidateQueries({ queryKey: ["ai-connections", props.companyId] }),
        client.invalidateQueries({ queryKey: ["claude-oauth-token-status", props.companyId] }),
        client.invalidateQueries({ queryKey: ["tools"] }),
      ]);
      if (!mounted.current) return;
      setRemoving(null);
      props.onChoose(null);
    } catch (cause) { if (mounted.current) setError(describeError(cause).body); }
    finally { if (mounted.current) setPending(false); }
  }
  return <div className="space-y-3">
    {current && <p className={`text-sm text-muted-foreground ${ANALYTICS_MASK_CLASS}`}>Connected subscription: {current.accountLabel ?? current.name}</p>}
    {accountsView.kind === "error" && <QueryErrorState error={accountsView.error} action="load saved subscriptions"
      onRetry={accountsView.retry} retrying={accountsView.isFetching} />}
    <div className="flex flex-wrap gap-2">
      <Button variant="outline" size="sm" disabled={busy} onClick={() => setChoosing(true)}>Use another subscription</Button>
      <Button variant="ghost" size="sm" disabled={busy} onClick={props.onChangeProvider}>Change provider</Button>
      {current && <Button variant="ghost" size="sm" className="text-destructive" disabled={busy}
        onClick={() => { setError(null); setRemoving(current); }}>Remove this connection</Button>}
    </div>
    {choosing && <div className="space-y-2">
      {own.filter(account => account.grantId !== current?.grantId && account.status === "connected").map(account =>
        <Button key={account.grantId} variant="outline" size="sm" className={ANALYTICS_MASK_CLASS} disabled={busy}
          onClick={() => props.onChoose(account)}>Use {account.accountLabel ?? account.name}</Button>)}
      <Button variant="outline" size="sm" disabled={busy} onClick={() => props.onChoose(null)}>Sign in to another account</Button>
    </div>}
    <AlertDialog open={Boolean(removing)} onOpenChange={open => { if (!open && !pending) setRemoving(null); }}>
      <AlertDialogContent className={ANALYTICS_MASK_CLASS}>
        <AlertDialogHeader>
          <AlertDialogTitle>Remove {removing?.name} from Paperclip?</AlertDialogTitle>
          <AlertDialogDescription>This deletes the saved connection and its credentials. Agents using it lose access.
            Your paid subscription stays active. You can sign in to another account next.</AlertDialogDescription>
        </AlertDialogHeader>
        {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
        <AlertDialogFooter>
          <AlertDialogCancel disabled={pending}>Keep connection</AlertDialogCancel>
          <AlertDialogAction disabled={busy} onClick={event => { event.preventDefault(); void remove(); }}>
            {pending ? "Removing…" : "Remove connection"}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  </div>;
}
