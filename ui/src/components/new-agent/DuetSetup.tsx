import { useEffect, useId, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { DuetInvitation } from "@paperclipai/shared";
import { useAccountIdentity } from "@/api/companies-query";
import { duetInvitationsApi } from "@/api/duetInvitations";
import { describeError } from "@/api/errors";
import { CLAUDE_CONNECTORS_URL } from "@/lib/duet-setup-prompt";
import { queryKeys } from "@/lib/queryKeys";
import { AdapterMark } from "../AdapterMark";
import { DuetConnectionPanel } from "../DuetConnectionPanel";
import { Button } from "../ui/button";
import { DialogDescription, DialogTitle } from "../ui/dialog";
import { Input } from "../ui/input";

interface Props {
  companyId: string;
  companyName: string;
  name: string;
  setName: (name: string) => void;
  onBack: () => void;
  onClose: () => void;
}

export function DuetSetup(props: Props) {
  const account = useAccountIdentity();
  return <DuetInvitationForm key={`${props.companyId}:${account.userId}`} {...props} account={account} />;
}

/** Returning to this tab rechecks the session. Stay mounted so the recheck hides the one-use code without losing it. */
function DuetInvitationForm({ companyId, companyName, account, name, setName, onBack, onClose }: Props & { account: ReturnType<typeof useAccountIdentity> }) {
  const { userId } = account;
  const cache = useQueryClient();
  const formId = useId();
  // Keep the selected invitation mounted when a completed hire leaves the resumable list.
  const [invitation, setInvitation] = useState<(DuetInvitation & { prepareInitialCode: boolean }) | null>(null);
  const resume = useQuery({
    queryKey: ["duet-invitation", companyId, userId],
    queryFn: ({ signal }) => duetInvitationsApi.resume(companyId, signal),
    enabled: account.current && !invitation,
    staleTime: 0,
  });
  useEffect(() => {
    const existing = resume.data;
    if (account.current && resume.isSuccess && resume.isFetchedAfterMount && existing) {
      setInvitation(current => current ?? { ...existing, prepareInitialCode: false });
    }
  }, [account.current, resume.isSuccess, resume.isFetchedAfterMount, resume.data]);
  const create = useMutation({
    mutationFn: () => duetInvitationsApi.create(companyId, name.trim()),
    onSuccess: result => {
      setInvitation({ ...result, prepareInitialCode: result.binding === null });
      void cache.invalidateQueries({ queryKey: queryKeys.agents.list(companyId) });
    },
  });
  const checking = !account.current && <div className="space-y-3 p-6">
    <DialogTitle>Connect Claude Duet</DialogTitle>
    <DialogDescription>{account.failed ? "Couldn’t confirm your Paperclip account." : "Checking your account…"}</DialogDescription>
    {account.failed && <Button onClick={() => void cache.invalidateQueries({ queryKey: queryKeys.auth.session })}>Try again</Button>}
  </div>;
  if (invitation) return <DuetConnectionPanel companyId={companyId} userId={userId} checking={checking} agentId={invitation.agent.id}
    invite={{ agentName: invitation.agent.name, companyName, approvalId: invitation.approvalId,
      prepareInitialCode: invitation.prepareInitialCode, onClose }} />;

  if (checking) return checking;

  const error = resume.error ?? create.error;
  const loaded = resume.isSuccess && resume.isFetchedAfterMount && !resume.data;
  return <>
    <div className="min-h-0 space-y-5 overflow-y-auto px-6 pb-6 pt-8 sm:px-8">
      <div className="space-y-3 pr-5">
        <AdapterMark type="claude_duet" className="size-10" />
        <DialogTitle className="text-xl font-semibold tracking-tight">Invite Claude Duet</DialogTitle>
        <DialogDescription>This name identifies your agent in {companyName}. Any Claude conversation with access to the connector can act as this agent.</DialogDescription>
      </div>
      {error && <div role="alert" className="space-y-2 text-sm text-destructive">
        <p>{describeError(error, { action: "load the Claude Duet invitation" }).body}</p>
        <Button variant="outline" onClick={() => { create.reset(); void resume.refetch(); }}>Check invitation</Button>
      </div>}
      {!loaded && !error && <p role="status" className="text-sm text-muted-foreground">Checking for an existing invitation…</p>}
      {loaded && <form id={formId} className="space-y-4" onSubmit={event => {
        event.preventDefault();
        if (name.trim() && !create.isPending && !error && !resume.isFetching) create.mutate();
      }}>
        <label className="block space-y-2 text-sm">
          <span className="font-medium">Agent name</span>
          <Input autoFocus autoComplete="off" maxLength={100} placeholder="Claude Duet" value={name}
            disabled={create.isPending} onChange={event => setName(event.target.value)} />
        </label>
        <p className="text-sm leading-relaxed text-muted-foreground">
          Claude allows one connector per server URL. Check <a href={CLAUDE_CONNECTORS_URL} target="_blank" rel="noopener noreferrer" className="underline underline-offset-2">Claude Connectors</a> first.
          If another agent uses this Paperclip server’s /mcp/runner URL, keep that connection and use a separate Claude account.
        </p>
        <p className="text-sm leading-relaxed text-muted-foreground">
          On Claude Team or Enterprise, other members can see the connector when you add it to the organization.
          Each member signs in separately with OAuth. Ask an owner to add it if needed.
        </p>
        <p className="text-sm leading-relaxed text-muted-foreground">
          Messages and assignments wait until you ask Duet to check Paperclip.
          Claude manages its own usage and does not report costs to Paperclip.
        </p>
      </form>}
    </div>
    <div className="flex items-center justify-between gap-3 border-t px-6 py-4 sm:px-8">
      <Button variant="ghost" disabled={create.isPending} onClick={onBack}>Back</Button>
      <Button type="submit" form={formId} disabled={!loaded || !!error || resume.isFetching || create.isPending || !name.trim()}>
        {create.isPending ? "Creating agent…" : "Continue"}
      </Button>
    </div>
  </>;
}
