import { MUSE_CLIENT_VERSION, MUSE_TASK_ACCESS_CLIENT_VERSION } from "@paperclipai/shared";
import { useRef } from "react";
import type { MuseRepairSnapshot } from "@/hooks/useMuseConnection";
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription,
  AlertDialogFooter, AlertDialogHeader, AlertDialogTitle,
} from "./ui/alert-dialog";
import { buttonVariants } from "./ui/button";

export function MuseRepairDialog({ snapshot, onCancel, onConfirm }: {
  snapshot: MuseRepairSnapshot | null;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  const count = snapshot?.liveAssignments;
  const uncertain = snapshot?.uncertainOperations;
  const trigger = useRef<HTMLElement | null>(null);
  return <AlertDialog open onOpenChange={open => { if (!open) onCancel(); }}>
    <AlertDialogContent className="max-h-(--sz-85dvh) overflow-y-auto"
      onOpenAutoFocus={() => { if (document.activeElement instanceof HTMLElement) trigger.current = document.activeElement; }}
      onCloseAutoFocus={event => {
        event.preventDefault();
        if (trigger.current?.isConnected) trigger.current.focus();
      }}>
      <AlertDialogHeader className="text-left">
        <AlertDialogTitle>{snapshot ? "Replace this Muse connection?" : "Muse status changed"}</AlertDialogTitle>
        <AlertDialogDescription asChild>
          {snapshot ? <div className="space-y-3">
            <p className="font-medium text-foreground">
              {count ? `${count} live assignment${count === 1 ? "" : "s"}` : "No live assignments reported"}
              {uncertain ? ` · ${uncertain} uncertain operation${uncertain === 1 ? "" : "s"}` : null}
            </p>
            <p>Paperclip will revoke this connection immediately and request cancellation of any work active then.
              Muse may still be running. Existing Stop reviews and unresolved changes stay open.</p>
            <p>You’ll need to authorize Muse again and verify a background reply. The new setup prompt uses v{MUSE_CLIENT_VERSION}.
              {snapshot.clientVersion === MUSE_TASK_ACCESS_CLIENT_VERSION && <> This connection reported v{snapshot.clientVersion}.
                To edit tasks or use <strong>Offer task in Muse</strong>, verify v{snapshot.clientVersion} again.</>}
            </p>
            <p><a className="text-foreground underline underline-offset-4" href="https://muse.ai" target="_blank" rel="noopener noreferrer">Open Muse</a>{" "}
              to check the current connection first.</p>
          </div> : <p role="alert">Review the connection again before replacing it.</p>}
        </AlertDialogDescription>
      </AlertDialogHeader>
      <AlertDialogFooter className="flex-row items-center justify-between sm:justify-between">
        <AlertDialogCancel type="button">{snapshot ? "Cancel" : "Back"}</AlertDialogCancel>
        {snapshot && <AlertDialogAction type="button" className={buttonVariants({ variant: "destructive" })} onClick={onConfirm}>
          Replace connection
        </AlertDialogAction>}
      </AlertDialogFooter>
    </AlertDialogContent>
  </AlertDialog>;
}
