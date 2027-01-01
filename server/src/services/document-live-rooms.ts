import type { DocumentLiveRevision, DocumentLiveStamp } from "@paperclipai/shared/document-live";
import { DocumentLiveRoom } from "../realtime/document-live-room.js";

interface OpenRoom {
  room: DocumentLiveRoom;
  leases: number;
  stop: () => void;
  closing: ReturnType<typeof setTimeout> | null;
}

const rooms = new Map<string, OpenRoom>();
const KEEP_EMPTY_ROOM_MS = 2 * 60_000;
const MAX_SAVED_STAMPS = 2_000;
const savedStamps = new Map<string, DocumentLiveStamp>();
const roomKey = (companyId: string, documentId: string) => `${companyId}:${documentId}`;

export interface DocumentLiveSave {
  companyId: string;
  documentId: string;
  stamp: DocumentLiveStamp;
}

export const documentLiveRooms = {
  open(companyId: string, documentId: string, watch: (room: DocumentLiveRoom) => () => void) {
    const key = roomKey(companyId, documentId);
    let open = rooms.get(key);
    if (!open) {
      const room = new DocumentLiveRoom(Date.now, (revisionId) => savedStamps.get(revisionId) ?? null);
      open = { room, leases: 0, stop: () => undefined, closing: null };
      rooms.set(key, open);
      open.stop = watch(room);
    }
    const lease = open;
    lease.leases += 1;
    if (lease.closing) clearTimeout(lease.closing);
    lease.closing = null;
    return {
      room: lease.room,
      release: () => {
        lease.leases -= 1;
        if (lease.leases > 0) return;
        lease.closing = setTimeout(() => {
          lease.stop();
          if (rooms.get(key) === lease) rooms.delete(key);
        }, KEEP_EMPTY_ROOM_MS);
        lease.closing.unref?.();
      },
    };
  },

  isOpen(companyId: string, documentId: string): boolean {
    return (rooms.get(roomKey(companyId, documentId))?.room.size ?? 0) > 0;
  },

  contributorsOf({ companyId, documentId, stamp }: DocumentLiveSave): string[] {
    return rooms.get(roomKey(companyId, documentId))?.room.contributorsOf(stamp) ?? [];
  },

  recordSave({ companyId, documentId, stamp }: DocumentLiveSave, revision: DocumentLiveRevision): void {
    const room = rooms.get(roomKey(companyId, documentId))?.room;
    if (!room?.isAt(stamp.epoch)) return;
    savedStamps.set(revision.id, stamp);
    if (savedStamps.size > MAX_SAVED_STAMPS) savedStamps.delete(savedStamps.keys().next().value!);
    room.include(null, stamp.version, revision);
  },
};
