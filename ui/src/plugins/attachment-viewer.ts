import { useMemo } from "react";
import type { PluginUiSlotDeclaration } from "@paperclipai/shared";
import { usePluginSlots, type ResolvedPluginSlot } from "./slots";

export type ViewableAttachment = {
  contentType: string;
  originalFilename?: string | null;
  byteSize: number | null;
};

export function matchesAttachmentViewer(
  slot: Pick<PluginUiSlotDeclaration, "type" | "attachmentMatch">,
  attachment: ViewableAttachment,
): boolean {
  const match = slot.type === "attachmentViewer" ? slot.attachmentMatch : undefined;
  if (!match) return false;
  if (match.maxBytes !== undefined && (attachment.byteSize === null || attachment.byteSize > match.maxBytes)) return false;
  const contentType = attachment.contentType.toLowerCase().split(";")[0]?.trim() ?? "";
  if (contentType && match.contentTypes?.includes(contentType)) return true;
  const filename = attachment.originalFilename?.trim().toLowerCase() ?? "";
  return Boolean(filename && match.extensions?.some((extension) => filename.endsWith(extension)));
}

export function useAttachmentViewerSlot(attachment: ViewableAttachment | null | undefined): {
  slot: ResolvedPluginSlot | null;
  ready: boolean;
} {
  const { slots, isLoading } = usePluginSlots({ slotTypes: ["attachmentViewer"], enabled: Boolean(attachment) });
  const contentType = attachment?.contentType;
  const originalFilename = attachment?.originalFilename;
  const byteSize = attachment?.byteSize;
  const slot = useMemo(() => {
    if (contentType === undefined || byteSize === undefined) return null;
    return slots.find((candidate) => matchesAttachmentViewer(candidate, { contentType, originalFilename, byteSize })) ?? null;
  }, [byteSize, contentType, originalFilename, slots]);
  return { slot, ready: slot !== null && !isLoading };
}
