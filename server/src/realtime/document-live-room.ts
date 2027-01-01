import { DOCUMENT_LIVE_MAX_LINEAGE } from "@paperclipai/shared/document-live";
import type {
  DocumentLiveClientMessage,
  DocumentLiveLineageStamp,
  DocumentLiveMode,
  DocumentLivePeer,
  DocumentLiveRevision,
  DocumentLiveSelection,
  DocumentLiveServerMessage,
  DocumentLiveStamp,
  DocumentLiveStep,
  DocumentLiveTypedStamp,
  DocumentLiveTypedText,
} from "@paperclipai/shared/document-live";
import { DocumentLiveTurns } from "./document-live-turns.js";

const SAVER_IDLE_MS = 3_000;
const MERGE_TIMEOUT_MS = 10_000;
const RESTART_WAIT_MS = 1_500;
const SEED_TIMEOUT_MS = 10_000;
const SNAPSHOT_AFTER_STEPS = 400;
const SNAPSHOT_AFTER_BYTES = 1024 * 1024;
export const DOCUMENT_LIVE_KEPT_CLOSED_WINDOWS = 200;
const KEPT_STEPS = 200;
const MAX_LOG_STEPS = 20_000;
const MAX_LOG_BYTES = 32 * 1024 * 1024;

export interface DocumentLiveMember {
  peer: DocumentLivePeer;
  schema: string;
  canWrite: boolean;
  at: DocumentLiveStamp | null;
  isWaiting: boolean;
  selection: { version: number; selection: DocumentLiveSelection | null } | null;
  lastStepAt: number;
  send: (message: string) => void;
  close: (reason: string) => void;
}

export type DocumentLiveTypedSave = DocumentLiveTypedStamp & { userId: string };

interface LoggedStep {
  step: DocumentLiveStep;
  clientId: string;
  isMerge: boolean;
  bytes: number;
}

type SeedMessage = Extract<DocumentLiveClientMessage, { type: "seed" }>;
type StepsMessage = Extract<DocumentLiveClientMessage, { type: "steps" }>;

const isBound = (mode: DocumentLiveMode) => mode !== "suggesting";

export class DocumentLiveRoom {
  private epoch: string | null = null;
  private lineage: DocumentLiveLineageStamp[] = [];
  private continuedFrom: DocumentLiveStamp | null = null;
  private version = 0;
  private doc: Record<string, unknown> | null = null;
  private docVersion = 0;
  private log: LoggedStep[] = [];
  private logStart = 0;
  private readonly lastStepOf = new Map<string, number>();
  private logBytes = 0;
  private schema: string | null = null;
  private included: DocumentLiveRevision | null = null;
  private savedVersion = 0;
  private knownRevisionNumber = 0;
  private typed: DocumentLiveTypedText | null = null;
  private earlySave: { revisionNumber: number; save: DocumentLiveTypedSave } | null = null;
  private changedAt = 0;
  private contributions = new Map<string, { first: number; last: number }>();
  private unsavedBefore = new Map<string, { first: number; last: number }>();
  private readonly members = new Map<string, DocumentLiveMember>();
  private readonly windowOwners = new Map<string, string>();
  private seederId: string | null = null;
  private seedTimer: ReturnType<typeof setTimeout> | null = null;
  private gatherTimer: ReturnType<typeof setTimeout> | null = null;
  private saverId: string | null = null;
  private snapshotAskedAt: number | null = null;
  private isLocked = false;
  private readonly turns = new DocumentLiveTurns();

  constructor(
    private readonly now: () => number = Date.now,
    private readonly findSavedStamp: (revisionId: string) => DocumentLiveStamp | null = () => null,
    private readonly findTypedSave: (revisionId: string) => DocumentLiveTypedSave | null = () => null,
  ) {}

  get size(): number {
    return this.members.size;
  }

  get isSeeded(): boolean {
    return this.epoch !== null;
  }

  freeColor(): number {
    const used = new Set([...this.members.values()].map(({ peer }) => peer.color));
    let color = 0;
    while (used.has(color)) color += 1;
    return color;
  }

  join(member: DocumentLiveMember): void {
    const { peer } = member;
    const previous = this.members.get(peer.id);
    if (previous) {
      this.leave(previous);
      previous.close("replaced");
    }
    member.isWaiting = isBound(peer.mode);
    const peers = [...this.members.values()].map((other) => other.peer);
    this.members.set(peer.id, member);
    this.noteWindowOwner(peer);
    this.creditUnsaved(member);
    this.send(member, { type: "welcome", self: peer, peers, canWrite: member.canWrite });
    this.broadcast({ type: "peer", peer }, peer.id);
    if (!isBound(peer.mode)) return;
    if (this.isSeeded) this.admit(member);
    else this.askForSeed();
  }

  leave(member: DocumentLiveMember): void {
    const { id } = member.peer;
    if (this.members.get(id) !== member) return;
    this.members.delete(id);
    this.noteWindowOwner(member.peer);
    this.turns.leave(id);
    this.broadcast({ type: "left", id });
    if (this.seederId === id) this.stopSeeding();
    if (this.members.size === 0) {
      this.saverId = null;
      if (!this.isSeeded) this.clear();
      return;
    }
    if (!this.isSeeded) {
      this.askForSeed();
      return;
    }
    if (this.saverId === id) this.assignSaver(this.nextSaver());
  }

  seed(
    member: DocumentLiveMember,
    { at, lineage, doc, steps, clientIds, merges, savedVersion, hasDraft }: Omit<SeedMessage, "type" | "revisionId">,
    revision: DocumentLiveRevision,
  ): void {
    if (this.seederId !== member.peer.id || !member.canWrite || this.isLocked || this.isSeeded) return;
    if (steps.length !== clientIds.length || steps.length !== merges.length || steps.length > (at?.version ?? 0)) return;
    this.stopSeeding();
    const saved = at ? null : this.findSavedStamp(revision.id);
    this.epoch = crypto.randomUUID();
    const typed = at || saved || hasDraft ? null : this.findTypedSave(revision.id);
    const start = at ?? lineage[0] ?? saved ?? (typed && { epoch: typed.epoch, version: typed.version, windowId: typed.windowId });
    this.lineage = (at ? [at, ...lineage] : start ? [start] : []).slice(0, DOCUMENT_LIVE_MAX_LINEAGE);
    this.continuedFrom = at;
    this.version = start ? start.version + (at || (start === saved && !hasDraft) ? 0 : 1) : 0;
    this.doc = doc;
    this.docVersion = this.version - steps.length;
    this.logStart = this.docVersion;
    steps.forEach((step, index) => {
      const version = this.docVersion + index + 1;
      this.addToLog(step, clientIds[index]!, merges[index]!);
      this.lastStepOf.set(clientIds[index]!, version);
      if (savedVersion === null || version <= savedVersion || merges[index]) return;
      const known = this.unsavedBefore.get(clientIds[index]!);
      this.unsavedBefore.set(clientIds[index]!, { first: known?.first ?? version, last: version });
    });
    for (const other of this.members.values()) this.creditUnsaved(other);
    this.schema = member.schema;
    this.included = revision;
    this.savedVersion = savedVersion ?? this.version;
    this.knownRevisionNumber = Math.max(this.knownRevisionNumber, revision.number);
    this.changedAt = this.now();
    this.saverId = member.peer.id;
    member.at = { epoch: this.epoch, version: this.version };
    const early = this.earlySave;
    this.earlySave = null;
    if (early && early.revisionNumber > revision.number && early.revisionNumber === this.knownRevisionNumber) {
      this.typed = this.readTypedSave(early.revisionNumber, early.save);
    }
    for (const other of this.members.values()) if (other.isWaiting) this.admit(other);
    this.endTypedWindow();
  }

  receiveSteps(member: DocumentLiveMember, message: StepsMessage): void {
    if (!this.isSeeded || !this.isAdmitted(member)) return;
    if (!member.canWrite || this.isLocked) {
      this.send(member, { type: "rejected", version: this.version, reason: "read_only" });
      return;
    }
    const { id, userId } = member.peer;
    if (!this.turns.enter(id, () => this.receiveSteps(member, message))) return;
    if (message.version !== this.version) {
      this.turns.giveNext(id);
      this.send(member, { type: "rejected", version: this.version, reason: "behind" });
      return;
    }
    for (const step of message.steps) {
      this.addToLog(step, id, message.isMerge);
    }
    const first = this.version + 1;
    this.version += message.steps.length;
    this.lastStepOf.set(id, this.version);
    if (!message.isMerge) {
      this.credit(userId, first, this.version);
    }
    member.selection = { version: this.version, selection: message.selection };
    this.send(member, { type: "ack", version: this.version });
    this.broadcast(
      { type: "steps", version: this.version, from: id, steps: message.steps, selection: message.selection, isMerge: message.isMerge },
      id,
      true,
    );
    const saver = this.saverId ? this.members.get(this.saverId) : undefined;
    const isMerging = this.knownRevisionNumber > this.included!.number && this.now() - this.changedAt < MERGE_TIMEOUT_MS;
    const isSaverIdle = !saver || this.now() - saver.lastStepAt > SAVER_IDLE_MS;
    if (!message.isMerge) member.lastStepAt = this.now();
    if (this.saverId !== id && isSaverIdle && !isMerging) this.assignSaver(id);
    this.limitLog();
    this.turns.finish(id);
  }

  private credit(userId: string, first: number, last: number): void {
    const known = this.contributions.get(userId);
    this.contributions.set(userId, { first: Math.min(known?.first ?? first, first), last: Math.max(known?.last ?? last, last) });
  }

  private creditUnsaved({ peer }: DocumentLiveMember): void {
    const unsaved = this.unsavedBefore.get(peer.id);
    this.unsavedBefore.delete(peer.id);
    if (unsaved) this.credit(peer.userId, unsaved.first, unsaved.last);
  }

  private addToLog(step: DocumentLiveStep, clientId: string, isMerge: boolean): void {
    const bytes = new TextEncoder().encode(JSON.stringify(step)).length;
    this.log.push({ step, clientId, isMerge, bytes });
    this.logBytes += bytes;
  }

  updatePresence(
    member: DocumentLiveMember,
    message: Extract<DocumentLiveClientMessage, { type: "presence" }>,
  ): void {
    if (message.mode !== member.peer.mode && isBound(message.mode) === isBound(member.peer.mode)) {
      member.peer = { ...member.peer, mode: message.mode };
      this.broadcast({ type: "peer", peer: member.peer }, member.peer.id);
    }
    if (!this.isAdmitted(member) || message.version > this.version) return;
    member.selection = { version: message.version, selection: message.selection };
    this.broadcast(
      { type: "cursor", id: member.peer.id, version: message.version, selection: message.selection },
      member.peer.id,
      true,
    );
  }

  include(member: DocumentLiveMember | null, version: number, revision: DocumentLiveRevision): void {
    if (!this.isSeeded || version > this.version || (member && (!member.canWrite || !this.isAdmitted(member)))) return;
    if (revision.number <= this.included!.number) return;
    this.included = revision;
    this.knownRevisionNumber = Math.max(this.knownRevisionNumber, revision.number);
    if (this.typed && this.typed.revisionNumber <= revision.number) this.typed = null;
    if (!member) this.savedVersion = Math.max(this.savedVersion, version);
    for (const contributions of member ? [] : [this.contributions, this.unsavedBefore]) {
      for (const [id, contribution] of contributions) {
        if (contribution.last <= version) contributions.delete(id);
        else contribution.first = Math.max(contribution.first, version + 1);
      }
    }
    this.broadcast({ type: "included", savedVersion: this.savedVersion, revision }, undefined, true);
  }

  takeSnapshot(member: DocumentLiveMember, version: number, doc: Record<string, unknown>): void {
    if (!this.isSeeded || !member.canWrite || this.isLocked || !this.isAdmitted(member)) return;
    if (this.snapshotAskedAt === null || version < this.docVersion || version > this.version) return;
    this.snapshotAskedAt = null;
    this.doc = doc;
    this.docVersion = version;
    const drop = Math.max(0, version - KEPT_STEPS - this.logStart);
    for (const { bytes } of this.log.splice(0, drop)) this.logBytes -= bytes;
    this.logStart += drop;
  }

  contributorsOf(stamp: DocumentLiveStamp): string[] | null {
    if (stamp.epoch !== this.epoch || stamp.version > this.version) return null;
    return [...this.contributions].filter(([, { first }]) => first <= stamp.version).map(([userId]) => userId);
  }

  isAt(epoch: string): boolean {
    return this.epoch === epoch;
  }

  noteDocument({ revisionNumber, revisionId, isLocked }: { revisionNumber: number; revisionId?: string | null; isLocked: boolean }): void {
    this.isLocked = isLocked;
    if (isLocked) this.snapshotAskedAt = null;
    if (isLocked && !this.isSeeded) this.stopSeeding();
    else this.askForSeed();
    if (revisionNumber <= this.knownRevisionNumber) return;
    this.knownRevisionNumber = revisionNumber;
    this.changedAt = this.now();
    const save = revisionId ? this.findTypedSave(revisionId) : null;
    this.earlySave = save && !this.isSeeded ? { revisionNumber, save } : null;
    const typed = save && this.readTypedSave(revisionNumber, save);
    if (typed) {
      this.typed = typed;
      this.endTypedWindow();
    }
    this.broadcast({ type: "changed", revisionNumber, typed: this.typed }, undefined, true);
  }

  private noteWindowOwner({ id: windowId, userId }: DocumentLiveMember["peer"]): void {
    this.windowOwners.delete(windowId);
    this.windowOwners.set(windowId, userId);
    let extra = this.windowOwners.size - this.members.size - DOCUMENT_LIVE_KEPT_CLOSED_WINDOWS;
    for (const id of this.windowOwners.keys()) {
      if (extra <= 0) return;
      if (this.members.has(id)) continue;
      this.windowOwners.delete(id);
      this.lastStepOf.delete(id);
      extra -= 1;
    }
  }

  private readTypedSave(revisionNumber: number, { epoch, version, windowId, userId }: DocumentLiveTypedSave): DocumentLiveTypedText | null {
    const owner = this.windowOwners.get(windowId);
    if (epoch === this.epoch) {
      return version <= this.version && owner === userId ? { revisionNumber, version, windowId } : null;
    }
    const before = this.lineage.find((stamp) => stamp.epoch === epoch);
    if (!before || (owner !== undefined && owner !== userId)) return null;
    const isStart = before.windowId === windowId && version <= before.version;
    return { revisionNumber, version: isStart ? before.version + 1 : Math.min(version, before.version), windowId };
  }

  private endTypedWindow(): void {
    const member = this.typed && this.members.get(this.typed.windowId);
    if (!member) return;
    this.leave(member);
    member.close("saved its last text");
  }

  setCanWrite(member: DocumentLiveMember, canWrite: boolean): void {
    if (member.canWrite === canWrite) return;
    member.canWrite = canWrite;
    if (this.members.get(member.peer.id) !== member) return;
    this.send(member, { type: "access", canWrite });
    if (!canWrite && this.seederId === member.peer.id) this.stopSeeding();
    if (!canWrite && this.saverId === member.peer.id) this.assignSaver(this.nextSaver());
    if (!this.isSeeded) this.askForSeed();
    else if (canWrite && !this.saverId && this.isAdmitted(member)) this.assignSaver(member.peer.id);
  }

  closeAll(reason: string): void {
    const members = [...this.members.values()];
    this.members.clear();
    this.clear();
    for (const member of members) member.close(reason);
  }

  private isAdmitted(member: DocumentLiveMember): boolean {
    return this.isSeeded && !member.isWaiting && isBound(member.peer.mode) && member.schema === this.schema;
  }

  private admit(member: DocumentLiveMember): void {
    if (member.schema !== this.schema) return;
    const { at } = member;
    const isKnown = at !== null
      && [{ epoch: this.epoch, version: this.version }, this.continuedFrom].some((stamp) => at.epoch === stamp?.epoch && at.version <= stamp.version);
    const canResume = isKnown && at.version >= this.logStart;
    const from = canResume ? at!.version : this.docVersion;
    const missed = this.log.slice(from - this.logStart);
    member.at = null;
    member.isWaiting = false;
    const saver = this.saverId ? this.members.get(this.saverId) : undefined;
    if (!saver && member.canWrite) this.saverId = member.peer.id;
    this.send(member, {
      type: "state",
      epoch: this.epoch!,
      version: this.version,
      lineage: this.lineage,
      doc: canResume ? null : this.doc,
      steps: missed.map(({ step }) => step),
      clientIds: missed.map(({ clientId }) => clientId),
      merges: missed.map(({ isMerge }) => isMerge),
      savedVersion: this.savedVersion,
      receivedVersion: this.lastStepOf.get(member.peer.id) ?? 0,
      included: this.included!,
      saverId: this.saverId,
    });
    if (this.knownRevisionNumber > this.included!.number) {
      this.send(member, { type: "changed", revisionNumber: this.knownRevisionNumber, typed: this.typed });
    }
    for (const other of this.members.values()) {
      if (other === member || !other.selection || !this.isAdmitted(other)) continue;
      this.send(member, { type: "cursor", id: other.peer.id, ...other.selection });
    }
  }

  private nextSaver(): string | null {
    const candidates = [...this.members.values()].filter((member) => member.canWrite && this.isAdmitted(member));
    candidates.sort((left, right) => right.lastStepAt - left.lastStepAt);
    return candidates[0]?.peer.id ?? null;
  }

  private assignSaver(id: string | null): void {
    if (id === null) {
      this.reset();
      return;
    }
    this.saverId = id;
    this.broadcast({ type: "saver", id }, undefined, true);
  }

  private askForSeed(hasWaited = false): void {
    if (this.isSeeded || this.isLocked || this.seederId) return;
    const candidates = [...this.members.values()].filter(({ canWrite, isWaiting }) => canWrite && isWaiting);
    if (!hasWaited && candidates.some(({ at }) => at !== null)) {
      this.gatherTimer ??= setTimeout(() => {
        this.gatherTimer = null;
        this.askForSeed(true);
      }, RESTART_WAIT_MS);
      this.gatherTimer.unref?.();
      return;
    }
    const seeder = candidates.sort((left, right) => (right.at?.version ?? -1) - (left.at?.version ?? -1))[0];
    if (!seeder) return;
    this.seederId = seeder.peer.id;
    this.seedTimer = setTimeout(() => {
      this.stopSeeding();
      this.leave(seeder);
      seeder.close("no answer");
    }, SEED_TIMEOUT_MS);
    this.seedTimer.unref?.();
    this.send(seeder, { type: "seed" });
  }

  private stopSeeding(): void {
    this.seederId = null;
    if (this.seedTimer) clearTimeout(this.seedTimer);
    this.seedTimer = null;
    if (this.gatherTimer) clearTimeout(this.gatherTimer);
    this.gatherTimer = null;
  }

  private limitLog(): void {
    if (this.log.length > MAX_LOG_STEPS || this.logBytes > MAX_LOG_BYTES) {
      this.reset();
      return;
    }
    const isLong = this.version - this.docVersion > SNAPSHOT_AFTER_STEPS || this.logBytes > SNAPSHOT_AFTER_BYTES;
    const wasAsked = this.snapshotAskedAt !== null && this.version - this.snapshotAskedAt < SNAPSHOT_AFTER_STEPS;
    if (!isLong || wasAsked) return;
    const saver = this.saverId ? this.members.get(this.saverId) : undefined;
    if (!saver) return;
    this.snapshotAskedAt = this.version;
    this.send(saver, { type: "snapshot" });
  }

  private reset(): void {
    this.broadcast({ type: "reset" }, undefined, true);
    this.clear();
  }

  private clear(): void {
    this.turns.clear();
    this.stopSeeding();
    this.epoch = null;
    this.lineage = [];
    this.continuedFrom = null;
    this.earlySave = null;
    this.version = 0;
    this.doc = null;
    this.docVersion = 0;
    this.log = [];
    this.logStart = 0;
    this.logBytes = 0;
    this.lastStepOf.clear();
    this.schema = null;
    this.included = null;
    this.typed = null;
    this.savedVersion = 0;
    this.contributions.clear();
    this.unsavedBefore.clear();
    this.saverId = null;
    this.snapshotAskedAt = null;
  }

  private send(member: DocumentLiveMember, message: DocumentLiveServerMessage): void {
    member.send(JSON.stringify(message));
  }

  private broadcast(message: DocumentLiveServerMessage, exceptId?: string, admittedOnly = false): void {
    const text = JSON.stringify(message);
    for (const [id, member] of this.members) {
      if (id === exceptId || (admittedOnly && !this.isAdmitted(member))) continue;
      member.send(text);
    }
  }
}
