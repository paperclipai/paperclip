import { useCallback } from "react";
import type { PluginUiSlotDeclaration } from "@paperclipai/shared";
import { isImageAttachment, isTextAttachment, isVideoAttachment } from "@/lib/issue-attachments";
import { usePluginSlots, type ResolvedPluginSlot } from "./slots";

export type ViewableAttachment = {
  contentType: string;
  originalFilename?: string | null;
  byteSize: number | null;
};

type ViewerSlotLike = Pick<PluginUiSlotDeclaration, "type" | "attachmentMatch">;

export function matchesAttachmentViewer(
  slot: ViewerSlotLike,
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

export function hostPreviewsAttachment(attachment: Pick<ViewableAttachment, "contentType" | "originalFilename">): boolean {
  const file = { contentType: attachment.contentType, originalFilename: attachment.originalFilename ?? null };
  return isTextAttachment(file) || isImageAttachment(file) || isVideoAttachment(file);
}

export function findAttachmentViewer<T extends ViewerSlotLike>(slots: readonly T[], attachment: ViewableAttachment): T | null {
  if (hostPreviewsAttachment(attachment)) return null;
  return slots.find((slot) => matchesAttachmentViewer(slot, attachment)) ?? null;
}

export function useAttachmentViewerSlot(attachment: ViewableAttachment | null | undefined): {
  slot: ResolvedPluginSlot | null;
  ready: boolean;
  pending: boolean;
} {
  const contentType = attachment?.contentType;
  const originalFilename = attachment?.originalFilename;
  const byteSize = attachment?.byteSize;
  const select = useCallback((slots: ResolvedPluginSlot[]) => {
    if (contentType === undefined || byteSize === undefined) return [];
    const match = findAttachmentViewer(slots, { contentType, originalFilename, byteSize });
    return match ? [match] : [];
  }, [byteSize, contentType, originalFilename]);
  const { slots, isLoading, listPending, modulesLoading } = usePluginSlots({ slotTypes: ["attachmentViewer"], enabled: Boolean(attachment), select });
  const slot = slots[0] ?? null;
  const pending = Boolean(attachment && !hostPreviewsAttachment(attachment)) && (listPending || (slot !== null && modulesLoading));
  return { slot, ready: slot !== null && !isLoading, pending };
}

const noViewers = (): ResolvedPluginSlot[] => [];

export function useOpensInTaskPanel(enabled: boolean): (attachment: ViewableAttachment) => boolean {
  const { slots } = usePluginSlots({ slotTypes: ["attachmentViewer"], enabled, select: enabled ? undefined : noViewers });
  return useCallback(
    (attachment: ViewableAttachment) => enabled && (isTextAttachment(attachment) || findAttachmentViewer(slots, attachment) !== null),
    [enabled, slots],
  );
}
