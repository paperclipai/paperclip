import { useMemo, useRef, useState } from "react";
import type { Agent } from "@paperclipai/shared";
import { ExperimentalMinichatSetting } from "@/components/ExperimentalMinichatSetting";
import { MinichatTriggerButton } from "@/components/minichat/MinichatTrigger";
import { MinichatWindow } from "@/components/minichat/MinichatWindow";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { storybookAgents } from "../../fixtures/paperclipData";
import {
  MINICHAT_SCENARIOS,
  type MinichatHostPageId,
  type MinichatMessage,
} from "./minichat-types";
import { MinichatHostPage } from "./MinichatHostPages";

export interface MinichatPrototypeProps {
  page?: MinichatHostPageId;
  initialOpen?: boolean;
  initialMinimized?: boolean;
  initialPickerOpen?: boolean;
  initialHoverDetailsOpen?: boolean;
  initialAgentWorking?: boolean;
  initialOffset?: { x: number; y: number };
  showAnimationControls?: boolean;
  unreadCounts?: Record<string, number>;
}

const DEMO_AGENTS: Agent[] = (() => {
  const preferredIds = ["agent-codex", "agent-researcher", "agent-analyst", "agent-writer"];
  const picked = preferredIds
    .map((id) => storybookAgents.find((a) => a.id === id))
    .filter((a): a is Agent => Boolean(a));
  if (picked.length >= 3) return picked;
  return storybookAgents.slice(0, 5);
})();

export function MinichatPrototype({
  page = "record",
  initialOpen = true,
  initialMinimized = false,
  initialPickerOpen = false,
  initialHoverDetailsOpen = false,
  initialAgentWorking = false,
  initialOffset = { x: 0, y: 0 },
  showAnimationControls = false,
  unreadCounts = { "agent-qa": 2 },
}: MinichatPrototypeProps) {
  const scenario = MINICHAT_SCENARIOS[page];
  const boundsRef = useRef<HTMLDivElement | null>(null);

  const defaultAgentId = useMemo(() => {
    if (
      scenario.context.defaultAgentId &&
      DEMO_AGENTS.some((a) => a.id === scenario.context.defaultAgentId)
    ) {
      return scenario.context.defaultAgentId;
    }
    return DEMO_AGENTS[0]?.id ?? "";
  }, [scenario.context.defaultAgentId]);

  const [open, setOpen] = useState(initialOpen);
  const [minimized, setMinimized] = useState(initialMinimized);
  const [activeAgentId, setActiveAgentId] = useState(defaultAgentId);
  const [messagesByAgent, setMessagesByAgent] = useState<Record<string, MinichatMessage[]>>(() => ({
    [defaultAgentId]: scenario.initialMessages,
  }));
  const [isWorking, setIsWorking] = useState(initialAgentWorking);
  const [reducedMotion, setReducedMotion] = useState(false);

  const activeAgent = DEMO_AGENTS.find((a) => a.id === activeAgentId) ?? DEMO_AGENTS[0];
  const currentMessages = messagesByAgent[activeAgentId] ?? [];

  const unreadMap = useMemo(() => {
    const map = new Map<string, number>();
    for (const [id, count] of Object.entries(unreadCounts)) {
      map.set(id, count);
    }
    return map;
  }, [unreadCounts]);

  const handleSendMessage = (body: string, attachContext: boolean) => {
    const sentContext = attachContext ? scenario.context : null;
    const nowLabel = "Just now";
    const userMsg: MinichatMessage = {
      id: `user-${Date.now()}`,
      author: "user",
      body,
      timestamp: nowLabel,
      pageContext: sentContext,
    };
    setMessagesByAgent((prev) => ({
      ...prev,
      [activeAgentId]: [...(prev[activeAgentId] ?? []), userMsg],
    }));
    setIsWorking(true);

    window.setTimeout(() => {
      const reply = scenario.simulatedReply(body, activeAgent, sentContext);
      const agentMsg: MinichatMessage = {
        id: `agent-${Date.now()}`,
        author: "agent",
        agentId: activeAgentId,
        body: reply.body,
        timestamp: "Just now",
        workSummary: reply.workSummary,
      };
      setMessagesByAgent((prev) => ({
        ...prev,
        [activeAgentId]: [...(prev[activeAgentId] ?? []), agentMsg],
      }));
      setIsWorking(false);
    }, 900);
  };

  const trigger = (
    <MinichatTriggerButton
      context={scenario.context}
      open={open}
      minimized={minimized}
      unreadCount={unreadMap.get(activeAgentId) ?? 0}
      onClick={() => {
        if (!open) {
          setOpen(true);
          setMinimized(false);
        } else if (minimized) {
          setMinimized(false);
        } else {
          setOpen(false);
        }
      }}
    />
  );

  return (
    <div
      ref={boundsRef}
      className="relative h-dvh min-h-[680px] w-full overflow-hidden bg-background text-foreground"
    >
      <MinichatHostPage page={page} agents={DEMO_AGENTS} minichatTrigger={trigger} />

      <MinichatWindow
        open={open}
        minimized={minimized}
        agents={DEMO_AGENTS}
        activeAgentId={activeAgentId}
        onSelectAgent={(id) => {
          setActiveAgentId(id);
          setIsWorking(false);
        }}
        context={scenario.context}
        messages={currentMessages}
        onSendMessage={handleSendMessage}
        onMinimizeChange={setMinimized}
        onClose={() => {
          setOpen(false);
          setMinimized(false);
        }}
        isAgentWorking={isWorking}
        unreadByAgentId={unreadMap}
        recentAgentIds={[DEMO_AGENTS[0]?.id ?? ""]}
        initialOffset={initialOffset}
        positioning="absolute"
        initialPickerOpen={initialPickerOpen}
        initialHoverDetailsOpen={initialHoverDetailsOpen}
        suggestedPrompt={scenario.suggestedPrompt}
        reducedMotion={reducedMotion}
        boundsRef={boundsRef}
      />

      {showAnimationControls && (
        <div className="absolute bottom-4 left-4 z-50 flex flex-wrap items-center gap-2 rounded-xl border border-border bg-popover/95 px-3 py-2 text-xs shadow-(--shadow-menu) backdrop-blur-md">
          <Badge variant="secondary" className="text-[11px]">
            Animation lab
          </Badge>
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="h-7 text-xs"
            onClick={() => {
              setOpen((v) => !v);
              setMinimized(false);
            }}
          >
            {open ? "Close window" : "Open window"}
          </Button>
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="h-7 text-xs"
            disabled={!open}
            onClick={() => setMinimized((v) => !v)}
          >
            {minimized ? "Expand pill" : "Minimize to pill"}
          </Button>
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="h-7 text-xs"
            disabled={!open || minimized}
            onClick={() => handleSendMessage(scenario.suggestedPrompt, true)}
          >
            Simulate send + reply
          </Button>
          <label className="ml-1 inline-flex cursor-pointer items-center gap-1.5 text-muted-foreground">
            <input
              type="checkbox"
              checked={reducedMotion}
              onChange={(e) => setReducedMotion(e.target.checked)}
              className="rounded border-border"
            />
            <span>Reduced motion</span>
          </label>
        </div>
      )}
    </div>
  );
}

export function ExperimentalMinichatSettingPreview() {
  return (
    <div className="min-h-[340px] bg-background p-6 text-foreground">
      <div className="mx-auto max-w-3xl space-y-3">
        <ExperimentalMinichatSetting />
      </div>
    </div>
  );
}
