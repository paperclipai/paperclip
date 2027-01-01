import type { DocumentLiveRevision, DocumentLiveStamp, DocumentLiveTypedStamp } from "@paperclipai/shared/document-live";
import { DocumentLiveRoom, type DocumentLiveTypedSave } from "../realtime/document-live-room.js";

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
const typedSaves = new Map<string, DocumentLiveTypedSave>();

function keep<Value>(saves: Map<string, Value>, revisionId: string, value: Value): void {
  saves.set(revisionId, value);
  if (saves.size > MAX_SAVED_STAMPS) saves.delete(saves.keys().next().value!);
}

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
      const room = new DocumentLiveRoom(
        Date.now,
        (revisionId) => savedStamps.get(revisionId) ?? null,
        (revisionId) => typedSaves.get(revisionId) ?? null,
      );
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

  noteSave({ companyId, documentId, stamp }: DocumentLiveSave, revisionId: string): void {
    const room = rooms.get(roomKey(companyId, documentId))?.room;
    if (!room?.isAt(stamp.epoch)) return;
    keep(savedStamps, revisionId, stamp);
  },

  noteTypedSave(
    { companyId, documentId, stamp, userId }: { companyId: string; documentId: string; stamp: DocumentLiveTypedStamp; userId: string },
    revisionId: string,
  ): void {
    if (rooms.get(roomKey(companyId, documentId))?.room.isAt(stamp.epoch)) keep(typedSaves, revisionId, { ...stamp, userId });
  },

  includesRevision(companyId: string, documentId: string, stamp: DocumentLiveStamp | undefined, revisionId: string | null): boolean {
    const saved = revisionId ? savedStamps.get(revisionId) : undefined;
    return Boolean(stamp && saved && rooms.get(roomKey(companyId, documentId))?.room.isAt(stamp.epoch)
      && saved.epoch === stamp.epoch && saved.version <= stamp.version);
  },

  recordSave({ companyId, documentId, stamp }: DocumentLiveSave, revision: DocumentLiveRevision): void {
    const room = rooms.get(roomKey(companyId, documentId))?.room;
    if (!room?.isAt(stamp.epoch)) return;
    room.include(null, stamp.version, revision);
  },
};
