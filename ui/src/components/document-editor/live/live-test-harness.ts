import { Editor } from "@tiptap/core";
import type { DocumentLiveClientMessage, DocumentLiveMode, DocumentLiveRevision, DocumentLiveStamp } from "@paperclipai/shared/document-live";
import { DocumentLiveRoom, type DocumentLiveMember, type DocumentLiveTypedSave } from "../../../../../server/src/realtime/document-live-room";
import { DocumentSource } from "../markdown/document-source";
import { changeMarkdown, replaceDocument, REMOTE_UPDATE } from "../replace-document";
import { documentSchemaExtensions } from "../schema/document-schema";
import { DocumentCollab, withCollab } from "./collab";
import { LiveDocumentSession, type TypedDraft } from "./live-document-session";
import { DocumentRemoteCursors } from "./remote-cursors";

export class TestServer {
  stamps = new Map<string, DocumentLiveStamp>();
  typedSaves = new Map<string, DocumentLiveTypedSave>();
  room = this.openRoom();
  revisions = new Map<string, DocumentLiveRevision>();
  latest: DocumentLiveRevision;
  delay: () => number = () => 0;
  sockets = new Set<TestSocket>();
  isDown = false;

  constructor(body: string) {
    this.latest = this.write(body);
  }

  private openRoom(): DocumentLiveRoom {
    return new DocumentLiveRoom(
      Date.now,
      (revisionId) => this.stamps.get(revisionId) ?? null,
      (revisionId) => this.typedSaves.get(revisionId) ?? null,
    );
  }

  private write(body: string): DocumentLiveRevision {
    const number = this.revisions.size + 1;
    const revision = { id: crypto.randomUUID(), number, body };
    this.revisions.set(revision.id, revision);
    this.latest = revision;
    return revision;
  }

  saveOutside(body: string) {
    this.write(body);
    this.room.noteDocument({ revisionNumber: this.latest.number, isLocked: false });
  }

  save(client: TestClient): boolean {
    const confirmed = client.session.confirmed();
    if (!confirmed || client.base.revisionId !== this.latest.id) return false;
    if (confirmed.body === client.base.body) return true;
    const revision = this.write(confirmed.body);
    if (!this.room.isAt(confirmed.stamp.epoch)) return true;
    this.stamps.set(revision.id, confirmed.stamp);
    this.room.include(null, confirmed.stamp.version, revision);
    return true;
  }

  saveTyped({ user, typed }: { user: string; typed: TypedDraft }) {
    const { id, number } = this.write(typed.body);
    this.typedSaves.set(id, { ...typed.stamp, userId: user });
    this.room.noteDocument({ revisionNumber: number, revisionId: id, isLocked: false });
  }

  stop() {
    this.isDown = true;
    this.restart();
  }

  closeEmptyRoom() {
    this.room = this.openRoom();
    this.room.noteDocument({ revisionNumber: this.latest.number, isLocked: false });
  }

  restart() {
    const sockets = [...this.sockets];
    this.room.closeAll("restart");
    this.stamps.clear();
    this.closeEmptyRoom();
    for (const socket of sockets) socket.drop();
  }
}

export class TestSocket {
  static users = 0;
  readyState: number = WebSocket.CONNECTING;
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  onclose: ((event: { code: number }) => void) | null = null;
  private member: DocumentLiveMember | null = null;
  private readonly room: DocumentLiveRoom;
  private toServer: Promise<void> = Promise.resolve();
  private toClient: Promise<void> = Promise.resolve();

  constructor(private readonly server: TestServer, private readonly user: string, private canWrite = true, isOffline = () => false) {
    this.room = server.room;
    server.sockets.add(this);
    this.toClient = this.later(this.toClient, () => {
      if (this.readyState !== WebSocket.CONNECTING) return;
      if (server.isDown || isOffline()) {
        this.drop();
        return;
      }
      this.readyState = WebSocket.OPEN;
      this.onopen?.();
    });
  }

  private later(queue: Promise<void>, run: () => void): Promise<void> {
    return queue.then(() => new Promise<void>((resolve) => setTimeout(() => {
      run();
      resolve();
    }, this.server.delay())));
  }

  send(text: string) {
    const message = JSON.parse(text) as DocumentLiveClientMessage;
    this.toServer = this.later(this.toServer, () => {
      if (this.server.sockets.has(this)) this.handle(message);
    });
  }

  private handle(message: DocumentLiveClientMessage) {
    const { room } = this;
    if (message.type === "join") {
      if (this.member) room.leave(this.member);
      this.member = {
        peer: { id: message.clientId, userId: this.user, name: this.user, imageUrl: null, color: room.freeColor(), mode: message.mode },
        schema: message.schema,
        canWrite: this.canWrite,
        at: message.at,
        isWaiting: true,
        selection: null,
        lastStepAt: 0,
        send: (reply) => {
          this.toClient = this.later(this.toClient, () => {
            if (this.readyState === WebSocket.OPEN) this.onmessage?.({ data: reply });
          });
        },
        close: () => this.drop(),
      };
      room.join(this.member);
      return;
    }
    if (!this.member) return;
    if (message.type === "steps") room.receiveSteps(this.member, message);
    else if (message.type === "presence") room.updatePresence(this.member, message);
    else if (message.type === "snapshot") room.takeSnapshot(this.member, message.version, message.doc);
    else if (message.type === "seed") room.seed(this.member, message, this.server.revisions.get(message.revisionId)!);
    else if (message.type === "include") room.include(this.member, message.version, this.server.revisions.get(message.revisionId)!);
  }

  setCanWrite(canWrite: boolean) {
    this.canWrite = canWrite;
    if (this.member) this.room.setCanWrite(this.member, canWrite);
  }

  drop() {
    if (!this.server.sockets.delete(this)) return;
    if (this.member) this.room.leave(this.member);
    this.readyState = WebSocket.CLOSED;
    this.onclose?.({ code: 1006 });
  }

  close() {
    this.readyState = WebSocket.CLOSING;
    this.toServer = this.later(this.toServer, () => this.drop());
  }
}

export class TestClient {
  readonly editor: Editor;
  readonly session: LiveDocumentSession;
  base: { body: string; revisionId: string };
  text: string;
  conflicts = 0;
  isOffline = false;
  socket: TestSocket | null = null;
  private source: DocumentSource;

  constructor(readonly server: TestServer, readonly user: string, options: { canWrite?: boolean; mode?: DocumentLiveMode; draft?: string; typed?: TypedDraft; autoMerge?: boolean } = {}) {
    const element = document.createElement("div");
    document.body.append(element);
    this.editor = new Editor({
      element,
      extensions: [...documentSchemaExtensions(), DocumentCollab, DocumentRemoteCursors],
    });
    const { latest } = server;
    this.base = { body: latest.body, revisionId: latest.id };
    this.text = options.typed?.body ?? options.draft ?? latest.body;
    this.source = new DocumentSource(this.editor.schema, this.text);
    replaceDocument(this.editor, this.source.doc);
    const publish = () => {
      this.text = this.source.serialize(this.editor.state.doc);
    };
    this.editor.on("update", ({ transaction }) => {
      if (!transaction.getMeta(REMOTE_UPDATE)) publish();
    });
    this.session = new LiveDocumentSession(() => {
      this.socket = new TestSocket(server, user, options.canWrite, () => this.isOffline);
      return this.socket as unknown as WebSocket;
    }, () => !server.isDown);
    this.session.setOwner({
      getBase: () => ({ ...this.base, typed: options.typed }),
      onState: () => undefined,
      onIncluded: ({ body, id }) => {
        this.base = { body, revisionId: id };
      },
      onChanged: () => {
        if (options.autoMerge === false || !this.session.getSnapshot().isSaver) return;
        if (!this.session.mergeRevision(server.latest)) this.conflicts += 1;
      },
      onConflict: () => {
        this.conflicts += 1;
      },
    });
    this.session.bind({
      editor: this.editor,
      getText: () => this.text,
      textOf: (doc) => this.source.serialize(doc),
      adopt: (doc, stamp) => {
        replaceDocument(this.editor, doc, { prepare: (transaction) => withCollab(transaction, { stamp, pending: [] }) });
        publish();
      },
      replaceDoc: (doc) => {
        replaceDocument(this.editor, doc);
        publish();
      },
      replaceText: (markdown) => {
        changeMarkdown(this.editor, this.text, markdown);
        publish();
      },
      useSource: (markdown) => {
        this.source = new DocumentSource(this.editor.schema, markdown);
        publish();
      },
    }, options.mode ?? "editing");
  }

  focus() {
    this.editor.emit("focus", { editor: this.editor, event: new FocusEvent("focus"), transaction: this.editor.state.tr });
  }

  typeAt(text: string, needle: string | null) {
    if (needle === null) {
      this.editor.view.dispatch(this.editor.state.tr.insertText(text));
      return;
    }
    let position = -1;
    this.editor.state.doc.descendants((node, offset) => {
      const index = node.isText ? node.text!.indexOf(needle) : -1;
      if (position < 0 && index >= 0) position = offset + index + needle.length;
    });
    this.editor.view.dispatch(this.editor.state.tr.insertText(text, position));
  }

  closePage(): { user: string; typed: TypedDraft } {
    const { body, includesLive } = this.session.typed()!;
    this.socket!.drop();
    this.leave();
    return { user: this.user, typed: { body, stamp: includesLive } };
  }

  leave() {
    if (this.editor.isDestroyed) return;
    this.session.unbind();
    this.editor.destroy();
  }
}
