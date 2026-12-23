import { Dialog, DialogContent, DialogTitle } from "./ui/dialog";
import { useQueryClient } from "@tanstack/react-query";
import { ConnectionSetupFlow } from "@/features/connections/ConnectionSetupFlow";
import { useState, type ReactNode } from "react";
import type { RequestConfirmationInteraction } from "@paperclipai/shared";
import { describeError } from "@/api/errors";
import { Button } from "./ui/button";
import { ProjectGitConnectionChoice } from "./ProjectGitConnectionChoice";
import { MarkdownBody, type MarkdownExternalReferenceMap } from "./MarkdownBody";

export function ProjectGitAuthorizationRequestCard({ interaction, onAccept, onReject, footerSlot, externalReferences }: {
  interaction: RequestConfirmationInteraction;
  onAccept?: (grantId: string) => Promise<void> | void;
  onReject?: () => Promise<void> | void;
  footerSlot?: ReactNode;
  externalReferences?: MarkdownExternalReferenceMap;
}) {
  const client = useQueryClient();
  const [connecting, setConnecting] = useState(false);
  const [selected, setSelected] = useState("");
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const act = async (action: () => Promise<void> | void) => {
    setPending(true); setError(null);
    try { await action(); } catch (error) { setError(describeError(error).body); }
    finally { setPending(false); }
  };
  if (interaction.status !== "pending") return <p className="text-sm text-muted-foreground">
    {interaction.status === "accepted" ? "GitHub access authorized. Paperclip will prepare the repositories and resume this task."
      : "GitHub access was not authorized."}
  </p>;
  return <div className="space-y-4">
    <MarkdownBody externalReferences={externalReferences}>{interaction.payload.prompt}</MarkdownBody>
    {onAccept ? <ProjectGitConnectionChoice companyId={interaction.companyId} projectId={interaction.payload.projectGitAuthorization?.projectId} value={selected} onChange={setSelected} disabled={pending} onConnect={() => setConnecting(true)} />
      : <p className="text-sm text-muted-foreground">Waiting for a project editor to authorize their GitHub connection.</p>}
    {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
    <div className="flex items-center justify-between gap-2">
      {footerSlot ?? <span />}
      <div className="flex items-center gap-2">
        {onReject && <Button type="button" variant="ghost" disabled={pending} onClick={() => void act(onReject)}>Decline</Button>}
        {onAccept && <Button type="button" disabled={!selected || pending} onClick={() => void act(() => onAccept(selected))}>
          {pending ? "Authorizing…" : "Authorize and continue"}
        </Button>}
      </div>
    </div>
    <Dialog open={connecting} onOpenChange={setConnecting}>
      <DialogContent showCloseButton={false} aria-describedby={undefined} className="max-h-(--sz-calc-18) overflow-y-auto sm:max-w-2xl">
        <DialogTitle className="sr-only">Connect GitHub</DialogTitle>
        {connecting && <ConnectionSetupFlow host="dialog" serviceSlug="github" forceNewConnection
          onCancel={() => setConnecting(false)} onComplete={() => {
            void client.invalidateQueries({ queryKey: ["project-git-authorization-options", interaction.companyId] });
            setConnecting(false);
          }} />}
      </DialogContent>
    </Dialog>
  </div>;
}
