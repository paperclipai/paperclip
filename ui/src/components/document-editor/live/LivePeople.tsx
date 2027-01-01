import type { Editor } from "@tiptap/core";
import { withAssetThumbnailSize } from "@paperclipai/shared";
import type { DocumentLivePeer } from "@paperclipai/shared/document-live";
import { deriveInitials } from "@/components/Identity";
import { Avatar, AvatarFallback, AvatarImage } from "@/components/ui/avatar";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { scrollToPosition } from "../ui/HeadingRail";
import type { DocumentLiveSnapshot } from "./live-document-session";
import { LIVE_COLORS, peerLabel, remoteCursors } from "./remote-cursors";

const MAX_SHOWN = 4;
const AVATAR_THUMBNAIL_PX = 48;

function activity({ mode }: DocumentLivePeer): string {
  if (mode === "suggesting") return "suggesting";
  return mode === "viewing" ? "viewing" : "editing";
}

export function LivePeople({ editor, live }: { editor: Editor; live: DocumentLiveSnapshot }) {
  const { peers, self } = live;
  if (peers.length === 0) return null;
  const hidden = peers.slice(MAX_SHOWN);
  return (
    <ul className="document-live-people" aria-label="People in this document" data-testid="document-live-people">
      {peers.slice(0, MAX_SHOWN).map((peer) => {
        const label = `${peerLabel(peer, self)}, ${activity(peer)}`;
        return (
          <li key={peer.id}>
            <Tooltip>
              <TooltipTrigger asChild>
                <button
                  type="button"
                  className="document-live-person"
                  data-live-color={peer.color % LIVE_COLORS}
                  aria-label={label}
                  onClick={() => {
                    const cursor = remoteCursors(editor.state).get(peer.id);
                    if (cursor) scrollToPosition(editor, Math.min(cursor.head, editor.state.doc.content.size), "center");
                  }}
                >
                  <Avatar size="xs">
                    {peer.imageUrl ? <AvatarImage src={withAssetThumbnailSize(peer.imageUrl, AVATAR_THUMBNAIL_PX)} alt="" /> : null}
                    <AvatarFallback>{deriveInitials(peer.name)}</AvatarFallback>
                  </Avatar>
                </button>
              </TooltipTrigger>
              <TooltipContent>{label}</TooltipContent>
            </Tooltip>
          </li>
        );
      })}
      {hidden.length > 0 ? (
        <li>
          <Tooltip>
            <TooltipTrigger asChild>
              <span tabIndex={0} className="document-live-more">{`+${hidden.length}`}</span>
            </TooltipTrigger>
            <TooltipContent>{hidden.map((peer) => peerLabel(peer, self)).join(", ")}</TooltipContent>
          </Tooltip>
        </li>
      ) : null}
    </ul>
  );
}
