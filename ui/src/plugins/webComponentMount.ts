import { createElement, useEffect, useRef } from "react";
import type { PluginSlotContext } from "./slotContext";
import type { ResolvedPluginSlot } from "./slots";

const RESERVED_WEB_COMPONENT_PROPS = new Set([
  "slot",
  "context",
  "pluginSlot",
  "pluginContext",
  "pluginComponentProps",
  "__proto__",
  "constructor",
  "prototype",
]);

export function PluginWebComponentMount({
  tagName,
  slot,
  context,
  componentProps,
  className,
}: {
  tagName: string;
  slot: ResolvedPluginSlot;
  context: PluginSlotContext;
  componentProps?: Record<string, unknown>;
  className?: string;
}) {
  const ref = useRef<HTMLElement | null>(null);

  useEffect(() => {
    if (!ref.current) return;
    // Bridge manifest slot/context metadata and host-specific props onto the custom element instance.
    const el = ref.current as HTMLElement & {
      pluginSlot?: ResolvedPluginSlot;
      pluginContext?: PluginSlotContext;
      pluginComponentProps?: Record<string, unknown>;
      [key: string]: unknown;
    };
    el.pluginSlot = slot;
    el.pluginContext = context;
    el.pluginComponentProps = componentProps;
    if (componentProps) {
      for (const [key, value] of Object.entries(componentProps)) {
        if (RESERVED_WEB_COMPONENT_PROPS.has(key)) continue;
        el[key] = value;
      }
    }
  }, [componentProps, context, slot]);

  return createElement(tagName, { ref, className });
}
