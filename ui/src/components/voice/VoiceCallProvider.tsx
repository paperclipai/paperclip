import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Button } from "@/components/ui/button";
import { trackPendingWrite } from "@/lib/reload-safety";
import type { NativeVoiceConversationProps } from "./NativeVoiceConversation";
import { VoiceCallContext } from "./VoiceCallContext";

const NativeVoiceConversation = lazy(() =>
  import("./NativeVoiceConversation").then((module) => ({ default: module.NativeVoiceConversation })),
);

/** Owns media above routes. Scope changes unmount the call and clean up media. */
export function VoiceCallProvider({ children, companyId, userId }: {
  children: ReactNode; companyId: string | null; userId: string | null;
}) {
  const [call, setCall] = useState<{ props: NativeVoiceConversationProps; userId: string | null; id: string } | null>(null);
  const returnFocus = useRef<HTMLElement | null>(null);
  const [ended, setEnded] = useState(false);
  const current = call?.props.companyId === companyId && call.userId === userId ? call : null;
  useEffect(() => { if (call && !current) setCall(null); }, [call, current]);
  const live = Boolean(current) && !ended;
  useEffect(() => live ? trackPendingWrite() : undefined, [live]);
  const open = useCallback((props: NativeVoiceConversationProps) => {
    if (props.companyId !== companyId || current) return;
    returnFocus.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    setEnded(false);
    const id = crypto.randomUUID();
    if (props.journal || props.client) {
      setCall({ props, userId, id });
      return;
    }
    const callerId = userId ?? "unresolved";
    void import("@/lib/voice-call-attempt").then(({ voiceCallJournal }) => {
      setCall((prev) => prev ?? { props: { ...props, journal: voiceCallJournal(sessionStorage, props.companyId, callerId) }, userId, id });
    });
  }, [companyId, userId, current]);
  const value = useMemo(() => ({ active: Boolean(current), open }), [current, open]);
  return <VoiceCallContext.Provider value={value}>
    {children}
    {current && <aside aria-label="Current voice call" className="fixed inset-x-4 bottom-(--mobile-nav-overlay-bottom) z-50 max-h-(--mobile-nav-overlay-max-h) overflow-y-auto rounded-lg border border-border bg-background p-4 shadow-lg sm:left-auto sm:w-96 md:bottom-4 md:max-h-(--sz-calc-18)">
      <Suspense fallback={null}>
        <NativeVoiceConversation {...current.props} key={current.id} managed autoStart onEndedChange={setEnded} />
      </Suspense>
      {ended && <Button variant="ghost" size="sm" onClick={() => { setCall(null); requestAnimationFrame(() => { if (returnFocus.current?.isConnected) returnFocus.current.focus(); }); }}>Close voice panel</Button>}
    </aside>}
  </VoiceCallContext.Provider>;
}
