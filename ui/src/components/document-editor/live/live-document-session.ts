import type { Editor } from "@tiptap/core";
import type { Node as ProseMirrorNode } from "@tiptap/pm/model";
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
import { DOCUMENT_LIVE_MAX_LINEAGE, DOCUMENT_LIVE_MAX_SEED_STEPS, DOCUMENT_LIVE_MAX_STEPS } from "@paperclipai/shared/document-live";
import { withLocalOperatorSocketToken } from "@/lib/local-operator";
import { tryCreateWebSocket } from "@/lib/websocket";
import { buildSameOriginWebSocketUrl } from "@/lib/websocket-url";
import { DocumentSource } from "../markdown/document-source";
import { readPendingInput, restoreSelection, restoreTypedSpace } from "../replace-document";
import { diffDocuments } from "../review/diff-documents";
import { keepLonger, mergeRemoteMarkdown } from "../review/suggestion-patches";
import { withInverses, applySteps, collabState, compactPending, confirmedTransform, describeSchema, mergeDocuments, readSteps, receiveSteps, setCollab, type PendingStep } from "./collab";
import { peerLabel, remoteCursors, setRemoteCursors, type RemoteCursor } from "./remote-cursors";

const SEND_INTERVAL_MS = 40;
const PRESENCE_INTERVAL_MS = 80;
const COMPOSING_LIMIT_MS = 1_500;
const RECONNECT_GRACE_MS = 15_000;
const RECONNECT_DELAYS_MS = [250, 1_000, 2_000, 4_000, 8_000, 15_000, 30_000];
const MAX_LIVE_RECONNECT_DELAY_MS = 4_000;
const MAX_REFUSALS = 4;
const READ_ONLY_RETRY_MS = 3_000;
const SETTLE_TIMEOUT_MS = 4_000;
const KEPT_STEPS = 1_000;
const PROVISIONAL_EPOCH = "";
const ACCESS_ENDED = 1008;

export type DocumentLiveStatus = "off" | "live" | "reconnecting";

export interface DocumentLiveSnapshot {
  status: DocumentLiveStatus;
  isSaver: boolean;
  self: DocumentLivePeer | null;
  peers: readonly DocumentLivePeer[];
}

export interface LiveContentHost {
  editor: Editor;
  getText: () => string;
  textOf: (doc: ProseMirrorNode) => string;
  adopt: (doc: ProseMirrorNode, stamp: DocumentLiveStamp) => void;
  replaceDoc: (doc: ProseMirrorNode) => void;
  replaceText: (markdown: string) => void;
  useSource: (markdown: string) => void;
}

export interface TypedDraft {
  body: string;
  stamp: DocumentLiveTypedStamp;
}

export interface LiveDocumentOwner {
  onState: (snapshot: DocumentLiveSnapshot) => void;
  getBase: () => { body: string; revisionId: string | null; typed?: TypedDraft | null } | null;
  onIncluded: (revision: DocumentLiveRevision) => void;
  onChanged: (revisionNumber: number) => void;
  onConflict: () => void;
}

export type LiveSocketFactory = () => WebSocket | null;

export interface LiveDocumentBinding {
  companyId: string;
  documentId: string;
  attach: (session: LiveDocumentSession | null) => LiveDocumentOwner | null;
  openSocket?: LiveSocketFactory;
}

interface PendingInclude {
  revision: DocumentLiveRevision;
  isSent: boolean;
}

export const NOT_LIVE: DocumentLiveSnapshot = { status: "off", isSaver: false, self: null, peers: [] };

export function documentLiveSocket(companyId: string, documentId: string): LiveSocketFactory {
  return () => tryCreateWebSocket(withLocalOperatorSocketToken(buildSameOriginWebSocketUrl(
    `/api/companies/${encodeURIComponent(companyId)}/documents/${encodeURIComponent(documentId)}/live`,
  )));
}

function countLeading(ids: readonly string[], id: string): number {
  const end = ids.findIndex((candidate) => candidate !== id);
  return end < 0 ? ids.length : end;
}

function docWithTyped(
  start: ProseMirrorNode,
  steps: ReturnType<typeof readSteps>,
  { epoch, version, lineage, clientIds }: { epoch: string; version: number; lineage: DocumentLiveLineageStamp[]; clientIds: readonly string[] },
  typed: DocumentLiveTypedStamp,
): ProseMirrorNode | null {
  const known = [{ epoch, version } as DocumentLiveLineageStamp, ...lineage].find((stamp) => stamp.epoch === typed.epoch);
  const isStart = known?.windowId === typed.windowId;
  const count = (isStart ? known!.version + 1 : Math.min(typed.version, known?.version ?? 0)) - (version - steps.length);
  if (!known || count < 0 || count > steps.length) return null;
  return applySteps(start, steps.slice(0, count + countLeading(clientIds.slice(count), typed.windowId)));
}

interface DocumentText {
  doc: ProseMirrorNode;
  text: string;
}

export class LiveDocumentSession {
  private readonly clientId = crypto.randomUUID();
  private peerId: string = this.clientId;
  private readonly listeners = new Set<() => void>();
  private snapshot = NOT_LIVE;
  private host: LiveContentHost | null = null;
  private editor: Editor | null = null;
  private owner: LiveDocumentOwner | null = null;
  private mode: DocumentLiveMode = "viewing";
  private socket: WebSocket | null = null;
  private isJoined = false;
  private canWrite = false;
  private attempts = 0;
  private refusals = 0;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private graceTimer: ReturnType<typeof setTimeout> | null = null;
  private sendTimer: ReturnType<typeof setTimeout> | null = null;
  private presenceTimer: ReturnType<typeof setTimeout> | null = null;
  private lastSentAt = 0;
  private inFlight = 0;
  private unconfirmedCount = 0;
  private hasFocused = false;
  private lastSelection = "";
  private included: DocumentLiveRevision | null = null;
  private changedRevisionNumber = 0;
  private typedText: DocumentLiveTypedText | null = null;
  private pendingInclude: PendingInclude | null = null;
  private isJoinMerge = false;
  private savedVersion: number | null = null;
  private confirmedSteps: (PendingStep & { version: number; clientId: string })[] = [];
  private lineage: DocumentLiveLineageStamp[] = [];
  private queue: DocumentLiveServerMessage[] = [];
  private queueTimer: ReturnType<typeof setTimeout> | null = null;
  private settleWaiters = new Set<() => void>();
  private includeWaiters = new Set<() => void>();
  private resumeWaiters = new Set<() => void>();
  private lastUse: Promise<unknown> | null = null;

  constructor(
    private readonly openSocket: LiveSocketFactory,
    private readonly isServerReachable: () => boolean = () => true,
  ) {}

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  getSnapshot = () => this.snapshot;

  setOwner(owner: LiveDocumentOwner | null) {
    this.owner = owner;
  }

  get isLive(): boolean {
    return this.snapshot.status === "live";
  }

  get includedRevision(): DocumentLiveRevision | null {
    return this.snapshot.status === "off" ? null : this.included;
  }

  get hasOtherWriters(): boolean {
    return this.isLive && this.snapshot.peers.some(({ mode }) => mode === "editing");
  }

  closeAfter(lastUse: Promise<unknown>) {
    this.lastUse = lastUse;
  }

  bind(host: LiveContentHost, mode: DocumentLiveMode) {
    this.unbind();
    this.host = host;
    this.editor = host.editor;
    this.mode = mode;
    this.hasFocused = host.editor.isFocused;
    host.editor.on("transaction", this.onTransaction);
    host.editor.on("focus", this.onFocus);
    host.editor.view.dom.addEventListener("compositionend", this.onCompositionEnd);
    window.addEventListener("online", this.reconnectNow);
    this.connect();
  }

  observe(editor: Editor) {
    this.unbind();
    this.editor = editor;
    this.mode = "suggesting";
    this.hasFocused = false;
    window.addEventListener("online", this.reconnectNow);
    this.connect();
  }

  unbind() {
    const { editor } = this;
    if (!editor) return;
    window.removeEventListener("online", this.reconnectNow);
    if (!editor.isDestroyed) {
      editor.off("transaction", this.onTransaction);
      editor.off("focus", this.onFocus);
      editor.view.dom.removeEventListener("compositionend", this.onCompositionEnd);
      this.flushQueue(true);
      this.sendSteps();
    }
    this.closeSocket(this.lastUse);
    this.detach();
    this.forget();
    this.host = null;
    this.editor = null;
  }

  setMode(mode: DocumentLiveMode) {
    if (this.mode === mode) return;
    this.mode = mode;
    this.lastSelection = "";
    this.schedulePresence();
  }

  waitForIncluded(revisionId: string | null): Promise<void> {
    if (!this.isLive || this.included?.id !== revisionId) return Promise.resolve();
    return this.waitIn(this.includeWaiters);
  }

  private waitIn(waiters: Set<() => void>): Promise<void> {
    return new Promise<void>((resolve) => {
      const finish = () => {
        clearTimeout(timer);
        waiters.delete(finish);
        resolve();
      };
      const timer = setTimeout(finish, SETTLE_TIMEOUT_MS);
      waiters.add(finish);
    });
  }

  retry() {
    if (!this.editor || this.socket) return;
    if (this.graceTimer) this.startGrace();
    this.reconnectNow();
  }

  async resume(): Promise<void> {
    if (this.snapshot.status !== "reconnecting") return;
    this.retry();
    await this.waitIn(this.resumeWaiters);
  }

  confirmed(): { body: string; stamp: DocumentLiveStamp } | null {
    const { host } = this;
    if (!host || !this.isLive) return null;
    const { stamp } = collabState(host.editor.state);
    return stamp ? { body: host.textOf(confirmedTransform(host.editor.state).doc), stamp } : null;
  }

  typed(): { body: string; includesLive: DocumentLiveTypedStamp } | null {
    const { host } = this;
    if (!host || this.snapshot.status === "off") return null;
    const { state } = host.editor;
    const { stamp } = collabState(state);
    return stamp ? { body: host.textOf(state.doc), includesLive: { ...stamp, windowId: this.peerId } } : null;
  }

  get hasPendingSteps(): boolean {
    return this.host !== null && collabState(this.host.editor.state).pending.length > 0;
  }

  async settle(): Promise<void> {
    if (this.host) readPendingInput(this.host.editor);
    if (!this.isLive || !this.hasPendingSteps) return;
    this.sendSteps();
    await this.waitIn(this.settleWaiters);
  }

  changeText(markdown: string) {
    const { host } = this;
    if (!host) return;
    const before = host.editor.state;
    host.replaceText(markdown);
    restoreTypedSpace(host.editor, before);
  }

  mergeRevision(revision: DocumentLiveRevision): boolean {
    const { host, included } = this;
    if (!host || !included || revision.number <= included.number || this.pendingInclude) return true;
    const text = host.getText();
    const shared = this.docWithTypedText(revision);
    const merged = shared
      ? this.mergeWithShared(shared, confirmedTransform(host.editor.state).doc, { doc: host.editor.state.doc, text }, { doc: this.parse(revision.body), text: revision.body })
      : mergeRemoteMarkdown(included.body, text, revision.body);
    if (merged === null) return false;
    const before = host.editor.state;
    this.includeAs(revision, merged);
    restoreTypedSpace(host.editor, before);
    return true;
  }

  private parse(markdown: string): ProseMirrorNode {
    return new DocumentSource(this.host!.editor.schema, markdown).doc;
  }

  private mergeWithShared(shared: ProseMirrorNode, received: ProseMirrorNode, mine: DocumentText, theirs: DocumentText): string {
    const { textOf } = this.host!;
    const receivedText = textOf(received);
    const known = mergeRemoteMarkdown(textOf(shared), receivedText, theirs.text, keepLonger) ?? textOf(mergeDocuments(shared, received, theirs.doc));
    const knownDoc = () => (known === theirs.text ? theirs.doc : this.parse(known));
    return mergeRemoteMarkdown(receivedText, mine.text, known, null) ?? textOf(mergeDocuments(received, mine.doc, knownDoc()));
  }

  private docWithTypedText(revision: DocumentLiveRevision): ProseMirrorNode | null {
    const { typedText } = this;
    const { stamp } = collabState(this.host!.editor.state);
    if (!typedText || !stamp || typedText.revisionNumber > revision.number) return null;
    const later = this.confirmedSteps.filter(({ version }) => version > typedText.version);
    if (later.length !== stamp.version - typedText.version) return null;
    const own = countLeading(later.map(({ clientId }) => clientId), typedText.windowId);
    return this.undoSteps(later.slice(own));
  }

  replaceWith(revision: DocumentLiveRevision) {
    this.includeAs(revision, revision.body);
  }

  keepOver(revision: DocumentLiveRevision) {
    if (this.host) this.includeAs(revision, this.host.getText());
  }

  private includeAs(revision: DocumentLiveRevision, text: string) {
    const { host } = this;
    if (!host) return;
    if (text !== host.getText()) {
      const typed = collabState(host.editor.state).pending.length;
      host.replaceText(text);
      const { stamp, pending } = collabState(host.editor.state);
      setCollab(host.editor, { stamp, pending: pending.map((entry, index) => (index < typed ? entry : { ...entry, isMerge: true })) });
    }
    this.pendingInclude = { revision, isSent: false };
    if (this.hasPendingSteps) this.scheduleSend();
    else this.sendInclude();
  }

  private sendInclude() {
    const { stamp } = collabState(this.host!.editor.state);
    if (!this.pendingInclude || !stamp || !this.isLive) return;
    this.send({ type: "include", version: stamp.version, revisionId: this.pendingInclude.revision.id });
  }

  private update(change: Partial<DocumentLiveSnapshot>) {
    this.snapshot = { ...this.snapshot, ...change };
    if (this.snapshot.status !== "reconnecting") for (const finish of [...this.resumeWaiters]) finish();
    for (const listener of [...this.listeners]) listener();
    this.owner?.onState(this.snapshot);
  }

  private connect() {
    if (this.socket || !this.editor) return;
    this.clearReconnect();
    const socket = this.openSocket();
    if (!socket) return;
    this.socket = socket;
    let wasOpened = false;
    socket.onopen = () => {
      if (this.socket !== socket) return;
      wasOpened = true;
      this.refusals = 0;
      this.join();
    };
    socket.onmessage = ({ data }) => {
      if (this.socket !== socket || typeof data !== "string") return;
      this.queue.push(JSON.parse(data) as DocumentLiveServerMessage);
      this.flushQueue();
    };
    socket.onclose = ({ code }) => {
      if (this.socket !== socket) return;
      this.socket = null;
      this.isJoined = false;
      this.inFlight = 0;
      if (!wasOpened && this.isServerReachable()) this.refusals += 1;
      this.pauseLive();
      if (code === ACCESS_ENDED || this.refusals >= MAX_REFUSALS) {
        this.detach();
        return;
      }
      const longest = this.snapshot.status === "reconnecting" ? MAX_LIVE_RECONNECT_DELAY_MS : Infinity;
      const delay = Math.min(longest, RECONNECT_DELAYS_MS[Math.min(this.attempts, RECONNECT_DELAYS_MS.length - 1)]!);
      this.attempts += 1;
      this.reconnectTimer = setTimeout(() => this.connect(), delay * (0.75 + Math.random() / 2));
    };
  }

  private join() {
    const { editor } = this;
    if (!editor) return;
    if (this.included && this.owner?.getBase()?.revisionId !== this.included.id) this.forget();
    const { stamp } = collabState(editor.state);
    this.isJoined = false;
    this.inFlight = 0;
    this.send({
      type: "join",
      clientId: this.clientId,
      schema: describeSchema(editor.schema),
      mode: this.mode,
      at: stamp && stamp.epoch !== PROVISIONAL_EPOCH ? stamp : null,
    });
  }

  private reconnectNow = () => {
    this.attempts = 0;
    this.refusals = 0;
    if (!this.socket) this.connect();
  };

  private clearReconnect() {
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
  }

  private closeSocket(lastUse: Promise<unknown> | null = null) {
    this.clearReconnect();
    const { socket } = this;
    this.socket = null;
    this.isJoined = false;
    this.inFlight = 0;
    if (!socket) return;
    if (socket.readyState === WebSocket.CONNECTING) socket.onopen = () => socket.close();
    else if (lastUse) void lastUse.catch(() => undefined).then(() => socket.close());
    else socket.close();
  }

  private pauseLive() {
    this.clearCursors();
    if (this.snapshot.status !== "live") {
      this.update({ peers: [], isSaver: false });
      if (this.snapshot.status === "off") this.detach();
      return;
    }
    this.update({ status: "reconnecting", isSaver: false, peers: [] });
    this.startGrace();
  }

  private startGrace() {
    if (this.graceTimer) clearTimeout(this.graceTimer);
    this.graceTimer = setTimeout(() => {
      if (!this.isServerReachable()) {
        this.startGrace();
        return;
      }
      this.detach();
      this.join();
    }, RECONNECT_GRACE_MS);
  }

  private detach() {
    if (this.graceTimer) clearTimeout(this.graceTimer);
    this.graceTimer = null;
    for (const timer of [this.sendTimer, this.presenceTimer, this.queueTimer]) if (timer) clearTimeout(timer);
    this.sendTimer = this.presenceTimer = this.queueTimer = null;
    this.queue = [];
    this.pendingInclude = null;
    this.inFlight = 0;
    this.lastSelection = "";
    this.clearCursors();
    this.finishSettling();
    if (this.snapshot.status !== "off") this.update(NOT_LIVE);
  }

  private forget() {
    this.included = null;
    this.changedRevisionNumber = 0;
    this.typedText = null;
    this.isJoinMerge = false;
    this.savedVersion = null;
    this.unconfirmedCount = 0;
    this.confirmedSteps = [];
    this.lineage = [];
    if (this.editor && !this.editor.isDestroyed && collabState(this.editor.state).stamp) {
      setCollab(this.editor, { stamp: null, pending: [] });
    }
  }

  private clearCursors() {
    if (this.editor && !this.editor.isDestroyed) setRemoteCursors(this.editor, new Map());
  }

  private finishSettling() {
    for (const finish of [...this.settleWaiters, ...this.includeWaiters]) finish();
  }

  private send(message: DocumentLiveClientMessage) {
    if (this.socket?.readyState === WebSocket.OPEN) this.socket.send(JSON.stringify(message));
  }

  private onCompositionEnd = () => {
    setTimeout(() => this.flushQueue(), 0);
  };

  private flushQueue(isForced = false) {
    const { editor } = this;
    if (!editor || editor.isDestroyed) {
      this.queue = [];
      return;
    }
    if (editor.view.composing && !isForced && this.queue.some(({ type }) => type === "steps")) {
      this.queueTimer ??= setTimeout(() => {
        this.queueTimer = null;
        this.flushQueue(true);
      }, COMPOSING_LIMIT_MS);
      return;
    }
    if (this.queueTimer) clearTimeout(this.queueTimer);
    this.queueTimer = null;
    while (this.queue.length > 0) {
      const message = this.queue.shift()!;
      try {
        this.receive(message);
      } catch (error) {
        console.error("Live document update failed", error);
        this.startOver();
        return;
      }
    }
  }

  private startOver() {
    const { editor } = this;
    if (!editor) return;
    this.closeSocket();
    this.detach();
    this.forget();
    this.reconnectTimer = setTimeout(() => this.connect(), RECONNECT_DELAYS_MS[1]);
  }

  private receive(message: DocumentLiveServerMessage) {
    switch (message.type) {
      case "welcome":
        this.canWrite = message.canWrite;
        this.peerId = message.self.id;
        this.update({ self: message.self, peers: message.peers });
        return;
      case "access":
        this.canWrite = message.canWrite;
        this.sendSteps();
        return;
      case "seed":
        this.seed();
        return;
      case "state":
        this.receiveState(message);
        return;
      case "ack":
        this.receiveAck(message.version);
        return;
      case "rejected":
        this.inFlight = 0;
        this.unconfirmedCount = 0;
        if (this.pendingInclude) this.pendingInclude.isSent = false;
        if (message.reason === "read_only") this.scheduleSend(READ_ONLY_RETRY_MS);
        else this.sendSteps();
        return;
      case "steps":
        this.receiveRemoteSteps(message);
        return;
      case "cursor":
        this.placeCursor(message.id, message.selection, message.version);
        return;
      case "peer":
        this.update({
          peers: this.snapshot.peers.some(({ id }) => id === message.peer.id)
            ? this.snapshot.peers.map((peer) => (peer.id === message.peer.id ? message.peer : peer))
            : [...this.snapshot.peers, message.peer],
        });
        return;
      case "left":
        this.update({ peers: this.snapshot.peers.filter(({ id }) => id !== message.id) });
        this.placeCursor(message.id, null, 0);
        return;
      case "saver":
        this.update({ isSaver: message.id === this.peerId });
        if (this.changedRevisionNumber > (this.included?.number ?? 0)) this.owner?.onChanged(this.changedRevisionNumber);
        return;
      case "included":
        this.receiveIncluded(message.revision);
        this.savedVersion = message.savedVersion;
        return;
      case "changed":
        this.changedRevisionNumber = Math.max(this.changedRevisionNumber, message.revisionNumber);
        this.typedText = message.typed;
        this.owner?.onChanged(message.revisionNumber);
        return;
      case "snapshot": {
        const { state } = this.editor!;
        const { stamp } = collabState(state);
        if (stamp) this.send({ type: "snapshot", version: stamp.version, doc: confirmedTransform(state).doc.toJSON() });
        return;
      }
      case "reset":
        this.pauseLive();
        this.join();
    }
  }

  private seed() {
    const { host } = this;
    const base = this.owner?.getBase();
    if (!host || !base?.revisionId) {
      this.closeSocket();
      return;
    }
    readPendingInput(host.editor);
    const { state } = host.editor;
    const { stamp } = collabState(state);
    const isResumed = stamp !== null && stamp.epoch !== PROVISIONAL_EPOCH;
    const recent = isResumed ? this.confirmedSteps.slice(-DOCUMENT_LIVE_MAX_SEED_STEPS) : [];
    const doc = isResumed ? this.undoSteps(recent) : state.doc;
    const typed = !isResumed && base.typed?.body === host.getText() ? base.typed.stamp : null;
    if (!isResumed) setCollab(host.editor, { stamp: { epoch: PROVISIONAL_EPOCH, version: 0 }, pending: [] });
    this.send({ type: "seed", at: isResumed ? stamp : null, lineage: isResumed ? this.lineage : typed ? [typed] : [], doc: doc.toJSON(), steps: recent.map(({ step }) => step.toJSON() as DocumentLiveStep), clientIds: recent.map(({ clientId }) => clientId), merges: recent.map(({ isMerge }) => isMerge === true), savedVersion: isResumed ? this.savedVersion : null, revisionId: this.included?.id ?? base.revisionId, hasDraft: !isResumed && host.getText() !== base.body });
  }

  private receiveState(message: Extract<DocumentLiveServerMessage, { type: "state" }>) {
    const { host, owner } = this;
    if (!host || !owner) return;
    const { editor } = host;
    readPendingInput(editor);
    compactPending(editor, this.unconfirmedCount);
    const { stamp, pending } = collabState(editor.state);
    const steps = readSteps(editor.schema, message.steps);
    const receivedCount = stamp && message.receivedVersion > stamp.version ? this.unconfirmedCount : 0;
    this.attempts = 0;
    if (message.doc) {
      const doc = applySteps(editor.schema.nodeFromJSON(message.doc), steps);
      const typed = stamp ? null : owner.getBase()?.typed ?? null;
      const typedOn = typed && docWithTyped(editor.schema.nodeFromJSON(message.doc), steps, message, typed.stamp);
      const mine = typedOn ? typed.body : host.getText();
      const myDoc = typedOn ? new DocumentSource(editor.schema, mine).doc : editor.state.doc;
      const theirs = host.textOf(doc);
      const shared = typedOn ?? this.sharedDoc(message);
      const base = shared ? host.textOf(shared) : owner.getBase()?.body ?? mine;
      const merged = shared
        ? this.mergeWithShared(shared, typedOn ? shared : confirmedTransform(editor.state, receivedCount).doc, { doc: myDoc, text: mine }, { doc, text: theirs })
        : mergeRemoteMarkdown(base, mine, theirs);
      if (merged === null) {
        this.closeSocket();
        this.detach();
        this.forget();
        owner.onConflict();
        return;
      }
      const before = editor.state;
      host.adopt(doc, { epoch: message.epoch, version: message.version });
      this.confirmedSteps = [];
      this.remember(withInverses(editor.schema.nodeFromJSON(message.doc), steps), message.version, message.clientIds, message.merges);
      const kept = this.canWrite && theirs === base
        ? mergeDocuments(shared ?? new DocumentSource(editor.schema, base).doc, myDoc, doc)
        : null;
      const keepsMine = kept !== null && diffDocuments(doc, kept).length > 0;
      this.isJoinMerge = !keepsMine && merged !== theirs;
      if (keepsMine) host.replaceDoc(kept);
      else if (merged !== theirs) host.replaceText(merged);
      restoreSelection(editor, before);
      restoreTypedSpace(editor, before);
    } else if (stamp?.epoch === PROVISIONAL_EPOCH) {
      setCollab(editor, { stamp: { epoch: message.epoch, version: message.version }, pending });
    } else if (stamp) {
      this.applyConfirmed(steps, message.clientIds, message.merges, { epoch: message.epoch, version: message.version });
    }
    this.unconfirmedCount = 0;
    this.savedVersion = message.savedVersion;
    this.lineage = message.lineage.slice(0, DOCUMENT_LIVE_MAX_LINEAGE - 1);
    if (this.graceTimer) clearTimeout(this.graceTimer);
    this.graceTimer = null;
    this.isJoined = true;
    this.changedRevisionNumber = 0;
    this.typedText = null;
    this.included = null;
    this.update({ status: "live", isSaver: message.saverId === this.peerId });
    this.receiveIncluded(message.included);
    this.lastSelection = "";
    this.schedulePresence();
    if (this.pendingInclude) this.pendingInclude.isSent = false;
    if (this.hasPendingSteps) this.scheduleSend();
    else this.sendInclude();
  }

  private receiveIncluded(revision: DocumentLiveRevision) {
    if (this.included && revision.number <= this.included.number) return;
    this.included = revision;
    if (this.pendingInclude && this.pendingInclude.revision.number <= revision.number) this.pendingInclude = null;
    this.host?.useSource(revision.body);
    this.owner?.onIncluded(revision);
    if (this.changedRevisionNumber > revision.number) this.owner?.onChanged(this.changedRevisionNumber);
    for (const finish of [...this.includeWaiters]) finish();
  }

  private receiveAck(version: number) {
    const { editor } = this.host!;
    const { stamp, pending } = collabState(editor.state);
    const count = version - stamp!.version;
    this.remember(pending.slice(0, count), version, Array<string>(count).fill(this.peerId));
    setCollab(editor, { stamp: { epoch: stamp!.epoch, version }, pending: pending.slice(count) });
    this.inFlight = 0;
    this.unconfirmedCount = 0;
    this.isJoinMerge = false;
    if (this.hasPendingSteps) {
      if (this.pendingInclude?.isSent) this.sendInclude();
      this.scheduleSend();
    } else {
      this.settled();
    }
  }

  private receiveRemoteSteps(message: Extract<DocumentLiveServerMessage, { type: "steps" }>) {
    const { host } = this;
    if (!host || !this.isJoined) return;
    const { editor } = host;
    readPendingInput(editor);
    const steps = readSteps(editor.schema, message.steps);
    if (this.isJoinMerge && this.hasPendingSteps) {
      const shown = editor.state;
      const before = confirmedTransform(shown).doc;
      const after = applySteps(before, steps);
      const merged = mergeRemoteMarkdown(host.textOf(before), host.getText(), host.textOf(after));
      if (merged !== null) {
        host.adopt(after, { epoch: collabState(editor.state).stamp!.epoch, version: message.version });
        this.remember(withInverses(before, steps), message.version, steps.map(() => message.from), steps.map(() => message.isMerge));
        if (merged !== host.getText()) host.replaceText(merged);
        restoreSelection(editor, shown);
        restoreTypedSpace(editor, shown);
        this.placeCursor(message.from, message.selection, message.version);
        if (this.hasPendingSteps) this.scheduleSend();
        else this.settled();
        return;
      }
    }
    this.applyConfirmed(steps, steps.map(() => message.from), steps.map(() => message.isMerge), { epoch: collabState(editor.state).stamp!.epoch, version: message.version });
    this.placeCursor(message.from, message.selection, message.version);
  }

  private applyConfirmed(steps: ReturnType<typeof readSteps>, clientIds: readonly string[], merges: readonly boolean[], next: DocumentLiveStamp) {
    const { editor } = this.host!;
    const { stamp, pending } = collabState(editor.state);
    if (next.version !== stamp!.version + steps.length) throw new Error("Live document steps are missing");
    let own = 0;
    while (own < steps.length && own < pending.length && clientIds[own] === this.peerId) own += 1;
    const { transaction, confirmed } = receiveSteps(editor.state, steps, own, next);
    this.remember(confirmed, next.version, clientIds, merges);
    editor.view.dispatch(transaction);
    if (!this.hasPendingSteps) this.settled();
  }

  private settled() {
    this.sendInclude();
    this.finishSettling();
  }

  private remember(steps: readonly PendingStep[], version: number, clientIds: readonly string[], merges?: readonly boolean[]) {
    steps.forEach((step, index) => this.confirmedSteps.push({ ...step, isMerge: merges ? merges[index] : step.isMerge, version: version - steps.length + index + 1, clientId: clientIds[index]! }));
    if (this.confirmedSteps.length > KEPT_STEPS * 2) this.confirmedSteps = this.confirmedSteps.slice(-KEPT_STEPS);
  }

  private sharedDoc(theirs: DocumentLiveLineageStamp & { lineage: DocumentLiveLineageStamp[] }): ProseMirrorNode | null {
    const { state } = this.host!.editor;
    const { stamp } = collabState(state);
    if (!stamp) return null;
    for (const mine of [stamp, ...this.lineage]) {
      const match = [theirs, ...theirs.lineage].find(({ epoch }) => epoch === mine.epoch);
      if (!match) continue;
      const version = Math.min(mine.version, match.version);
      const later = this.confirmedSteps.filter((step) => step.version > version);
      if (later.length !== stamp.version - version) return null;
      const own = match.windowId && match.version === version ? countLeading(later.map(({ clientId }) => clientId), match.windowId) : 0;
      return this.undoSteps(later.slice(own));
    }
    return null;
  }

  private undoSteps(steps: readonly PendingStep[]): ProseMirrorNode {
    const transform = confirmedTransform(this.host!.editor.state);
    for (const { inverted } of [...steps].reverse()) transform.step(inverted);
    return transform.doc;
  }

  private placeCursor(id: string, selection: DocumentLiveSelection | null, version: number) {
    const { editor } = this;
    if (!editor || editor.isDestroyed) return;
    const next = new Map(remoteCursors(editor.state));
    const peer = this.snapshot.peers.find((candidate) => candidate.id === id);
    if (!selection || !peer) {
      if (next.delete(id)) setRemoteCursors(editor, next);
      return;
    }
    const later = this.confirmedSteps.filter((entry) => entry.version > version).map(({ step }) => step.getMap());
    const own = collabState(editor.state).pending.map(({ step }) => step.getMap());
    const place = (position: number) => [...later, ...own].reduce((current, map) => map.map(current, -1), position);
    const cursor: RemoteCursor = {
      peer,
      label: peerLabel(peer, this.snapshot.self),
      anchor: place(selection.anchor),
      head: place(selection.head),
      movedAt: Date.now(),
    };
    setRemoteCursors(editor, next.set(id, cursor));
  }

  private onTransaction = ({ transaction }: { transaction: { docChanged: boolean; selectionSet: boolean } }) => {
    if (transaction.docChanged && this.isLive && this.hasPendingSteps) this.scheduleSend();
    if (transaction.docChanged || transaction.selectionSet) this.schedulePresence();
  };

  private onFocus = () => {
    this.hasFocused = true;
    this.schedulePresence();
  };

  private scheduleSend(delay = 0) {
    if (this.sendTimer || !this.isLive || this.inFlight > 0) return;
    const wait = Math.max(delay, this.lastSentAt + SEND_INTERVAL_MS - Date.now());
    this.sendTimer = setTimeout(() => {
      this.sendTimer = null;
      this.sendSteps();
    }, Math.max(0, wait));
  }

  private sendSteps() {
    const { host } = this;
    if (!host || !this.isLive || !this.isJoined || !this.canWrite || this.inFlight > 0) return;
    compactPending(host.editor, 0);
    const { stamp, pending } = collabState(host.editor.state);
    if (!stamp || pending.length === 0) return;
    const batch = pending.slice(0, DOCUMENT_LIVE_MAX_STEPS);
    const isWhole = batch.length === pending.length;
    this.inFlight = batch.length;
    this.unconfirmedCount = batch.length;
    this.lastSentAt = Date.now();
    if (this.pendingInclude && isWhole) this.pendingInclude.isSent = true;
    const selection = isWhole ? this.ownSelection() : null;
    this.lastSelection = JSON.stringify(selection);
    this.send({ type: "steps", version: stamp.version, steps: batch.map(({ step }) => step.toJSON() as DocumentLiveStep), selection, isMerge: batch.every(({ isMerge }) => isMerge === true) });
  }

  private ownSelection(): DocumentLiveSelection | null {
    const { host } = this;
    if (!host || !this.hasFocused) return null;
    const { anchor, head } = host.editor.state.selection;
    return { anchor, head };
  }

  private schedulePresence() {
    if (this.presenceTimer || !this.isJoined) return;
    this.presenceTimer = setTimeout(() => {
      this.presenceTimer = null;
      if (!this.host || !this.isLive || this.hasPendingSteps) return;
      const { stamp } = collabState(this.host.editor.state);
      const selection = this.ownSelection();
      const text = `${this.mode}${JSON.stringify(selection)}`;
      if (!stamp || text === this.lastSelection) return;
      this.lastSelection = text;
      this.send({ type: "presence", version: stamp.version, selection, mode: this.mode });
    }, PRESENCE_INTERVAL_MS);
  }
}
