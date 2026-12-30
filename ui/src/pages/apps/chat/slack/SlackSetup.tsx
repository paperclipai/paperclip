import { useQuery } from "@tanstack/react-query";
import { useRef, type ComponentProps } from "react";
import type { PluginChatSetupMethodProps } from "@paperclipai/plugin-sdk/ui";
import { chatEndpointsApi, type ChatEndpoint } from "@/api/chatEndpoints";
import type { AvatarAgent } from "@/components/AgentAvatar";
import { PluginSlotMount, usePluginSlots } from "@/plugins/slots";
import { OwnSlackAppSetup } from "./OwnSlackAppSetup";
import { ManagedSlackSetup } from "./ManagedSlackSetup";
import { SlackConnectingCard } from "./SlackConnectingCard";

export function SlackSetup(
  props: ComponentProps<typeof OwnSlackAppSetup> & {
    agent?: AvatarAgent | null;
    autoStart?: boolean;
    reconnect?: boolean;
  },
) {
  const isManaged = props.endpoint.setup?.slackSetupMethod === "managed";
  const choices = useQuery({
    queryKey: ["slack-managed-workspaces", props.endpoint.companyId],
    queryFn: () => chatEndpointsApi.slackSetupOptions(props.endpoint.companyId),
    enabled: !isManaged,
  });
  const { slots, isLoading, hasDiscoveryFailure, errorMessage } = usePluginSlots({
    slotTypes: ["chatSetupMethod"],
    companyId: props.endpoint.companyId,
    enabled: isManaged,
  });

  const sessionKey = `${props.endpoint.companyId}:${props.endpoint.id}:${isManaged ? "managed" : "other"}`;
  const latchedFlowRef = useRef<{
    sessionKey: string;
    mode: "legacy" | "plugin";
    slot?: (typeof slots)[number];
  } | null>(null);
  if (latchedFlowRef.current && latchedFlowRef.current.sessionKey !== sessionKey) {
    latchedFlowRef.current = null;
  }

  if (!isManaged) {
    return (
      <OwnSlackAppSetup
        {...props}
        onManaged={
          choices.data?.defaultMethod === "managed" && !props.endpoint.setup?.slackRegistration
            ? async () =>
                props.onSaved(
                  await chatEndpointsApi.update(props.endpoint.id, {
                    slackSetupMethod: "managed",
                  }),
                )
            : undefined
        }
      />
    );
  }

  const resolvedAgent = props.agent ?? {
    id: props.endpoint.assignedAgentId,
    name: props.endpoint.assignedAgentName,
  };
  if (!latchedFlowRef.current) {
    if (isLoading && !errorMessage && !hasDiscoveryFailure) {
      return <SlackConnectingCard agent={resolvedAgent} label="Loading Slack" />;
    }
    if (errorMessage || hasDiscoveryFailure || slots.length !== 1) {
      latchedFlowRef.current = { sessionKey, mode: "legacy" };
    } else {
      latchedFlowRef.current = { sessionKey, mode: "plugin", slot: slots[0]! };
    }
  }

  const legacyFallback = <ManagedSlackSetup {...props} />;
  if (latchedFlowRef.current.mode === "legacy") {
    return legacyFallback;
  }
  const activeSlot =
    slots.find(
      (candidate) =>
        candidate.pluginId === latchedFlowRef.current?.slot?.pluginId &&
        candidate.id === latchedFlowRef.current?.slot?.id,
    ) ?? latchedFlowRef.current.slot!;

  const slotProps: Omit<PluginChatSetupMethodProps, "context"> = {
    chatSetupMethod: {
      channel: "slack",
      method: "managed",
      companyId: props.endpoint.companyId,
      endpoint: {
        id: props.endpoint.id,
        companyId: props.endpoint.companyId,
        provider: props.endpoint.provider,
        status: props.endpoint.status,
        assignedAgentId: props.endpoint.assignedAgentId,
        assignedAgentName: props.endpoint.assignedAgentName,
        ...(props.endpoint.setup
          ? { setup: props.endpoint.setup as Record<string, unknown> }
          : {}),
      },
      agent: props.agent
        ? {
            id: props.agent.id,
            name: props.agent.name,
            avatarUrl: props.agent.avatarUrl ?? null,
          }
        : null,
      disabled: props.disabled,
      autoStart: props.autoStart,
      reconnect: props.reconnect,
      saveDetails: props.saveDetails,
      onSaved: (saved) => {
        if (saved && typeof saved === "object" && "id" in saved) {
          props.onSaved(saved as ChatEndpoint);
        }
      },
      onBusy: props.onBusy,
      onSaveExit: props.onSaveExit,
      onConnected: props.onContinue,
      onBack: props.onSaveExit,
    },
  };

  return (
    <PluginSlotMount
      slot={activeSlot}
      context={{ companyId: props.endpoint.companyId, companyPrefix: null }}
      componentProps={{ ...slotProps }}
      fallback={legacyFallback}
      reactOnly
    />
  );
}
