import http from "node:http";
import type { AddressInfo } from "node:net";
import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { WebSocket } from "ws";
import type { DocumentLiveServerMessage } from "@paperclipai/shared/document-live";
import { DOCUMENT_LIVE_KEPT_CLOSED_WINDOWS, DocumentLiveRoom, type DocumentLiveMember, type DocumentLiveTypedSave } from "../realtime/document-live-room.js";
import { setupDocumentLiveWebSocketServer } from "../realtime/document-live-ws.js";
import { publishLiveEvent } from "../services/live-events.js";

const access = vi.hoisted(() => ({ readAccess: vi.fn(), readRevision: vi.fn(), readHead: vi.fn(), readPerson: vi.fn() }));
const authorizeUpgrade = vi.hoisted(() => vi.fn());
vi.mock("../services/document-live-access.js", () => ({ documentLiveAccessService: () => access }));
vi.mock("../realtime/live-events-ws.js", () => ({ authorizeUpgrade }));

const step = { stepType: "replace" };
const revision = (number: number) => ({ id: `revision-${number}`, number, body: `Body ${number}` });

function member(name: string, options: Partial<DocumentLiveMember> = {}) {
  const received: DocumentLiveServerMessage[] = [];
  return Object.assign({
    peer: { id: name, userId: name, name, imageUrl: null, color: 0, mode: "editing" as const },
    schema: "1",
    canWrite: true,
    at: null,
    isWaiting: true,
    selection: null,
    lastStepAt: 0,
    send: (text: string) => void received.push(JSON.parse(text)),
    close: vi.fn(),
  } satisfies DocumentLiveMember, options, {
    received,
    of: <Type extends DocumentLiveServerMessage["type"]>(type: Type) =>
      received.filter((message): message is Extract<DocumentLiveServerMessage, { type: Type }> => message.type === type),
  });
}

describe("a live document room", () => {
  let now = 0;
  beforeEach(() => {
    now = 1_000;
    vi.useFakeTimers();
  });
  afterEach(() => void vi.useRealTimers());

  function openRoom() {
    const room = new DocumentLiveRoom(() => now);
    const ann = member("Ann");
    room.join(ann);
    expect(ann.of("seed")).toHaveLength(1);
    room.seed(ann, { at: null, lineage: [], doc: { type: "doc" }, steps: [], clientIds: [], merges: [], savedVersion: null }, revision(1));
    const ben = member("Ben");
    room.join(ben);
    return { room, ann, ben };
  }
  const type = (room: DocumentLiveRoom, who: DocumentLiveMember, version: number, isMerge = false) =>
    room.receiveSteps(who, { type: "steps", version, steps: [step], selection: null, isMerge });

  it("orders steps and refuses those made on an older version", () => {
    const { room, ann, ben } = openRoom();
    type(room, ann, 0);
    type(room, ben, 0);
    expect(ben.of("rejected")).toEqual([{ type: "rejected", version: 1, reason: "behind" }]);
    type(room, ben, 1);
    expect(ann.of("steps")).toMatchObject([{ version: 2, from: "Ben" }]);
    const cat = member("Cat");
    room.join(cat);
    expect(cat.of("state")).toMatchObject([{ version: 2, doc: { type: "doc" }, clientIds: ["Ann", "Ben"], savedVersion: 0, saverId: "Ann" }]);
  });

  it("gives the next turn to a person who came too late, for a short time", () => {
    const { room, ann, ben } = openRoom();
    type(room, ann, 0);
    type(room, ben, 0);
    type(room, ann, 1);
    expect(ann.of("ack")).toHaveLength(1);
    type(room, ben, 1);
    expect(ben.of("ack")).toEqual([{ type: "ack", version: 2 }]);
    expect(ann.of("rejected")).toEqual([{ type: "rejected", version: 2, reason: "behind" }]);

    type(room, ben, 2);
    expect(ben.of("ack")).toHaveLength(1);
    vi.advanceTimersByTime(100);
    expect(ben.of("ack")).toHaveLength(2);
    type(room, ann, 2);
    room.leave(ann);
    type(room, ben, 3);
    expect(ben.of("ack")).toHaveLength(3);
  });

  it("takes no steps from readers or on a locked document", () => {
    const { room, ann, ben } = openRoom();
    room.setCanWrite(ben, false);
    type(room, ben, 0);
    room.noteDocument({ revisionNumber: 1, isLocked: true });
    type(room, ann, 0);
    expect([ann, ben].map((who) => who.of("rejected")[0]?.reason)).toEqual(["read_only", "read_only"]);
  });

  it("shares no text of a locked document until it is unlocked", () => {
    const room = new DocumentLiveRoom(() => now);
    const [ann, ben] = [member("Ann"), member("Ben")];
    const seed = { at: null, lineage: [], doc: { type: "doc" }, steps: [], clientIds: [], merges: [], savedVersion: null };
    room.join(ann);
    room.noteDocument({ revisionNumber: 1, isLocked: true });
    room.seed(ann, seed, revision(1));
    room.join(ben);
    expect([ann, ben].flatMap((who) => who.of("state"))).toEqual([]);
    expect(ben.of("seed")).toEqual([]);
    room.noteDocument({ revisionNumber: 1, isLocked: false });
    expect(ann.of("seed")).toHaveLength(2);
    room.seed(ann, seed, revision(1));
    expect(ben.of("state")).toHaveLength(1);
  });

  it("takes no shortened text while the document is locked", () => {
    const { room, ann } = openRoom();
    for (let version = 0; version <= 401; version += 1) type(room, ann, version);
    expect(ann.of("snapshot")).toHaveLength(1);
    const forged = { type: "doc", content: [] };
    room.noteDocument({ revisionNumber: 1, isLocked: true });
    room.takeSnapshot(ann, 402, forged);
    room.noteDocument({ revisionNumber: 1, isLocked: false });
    room.takeSnapshot(ann, 402, forged);
    const cleo = member("Cleo");
    room.join(cleo);
    expect(cleo.of("state")[0]?.doc).toEqual({ type: "doc" });
    type(room, ann, 402);
    expect(ann.of("snapshot")).toHaveLength(2);
  });

  it("asks another writer for the text when the one it asked may no longer write", () => {
    const room = new DocumentLiveRoom(() => now);
    const [ann, ben] = [member("Ann"), member("Ben")];
    const seed = { at: null, lineage: [], doc: { type: "doc" }, steps: [], clientIds: [], merges: [], savedVersion: null };
    room.join(ann);
    room.join(ben);
    room.setCanWrite(ann, false);
    expect(ben.of("seed")).toHaveLength(1);
    room.seed(ann, { ...seed, doc: { type: "doc", content: ["Ann"] } }, revision(1));
    expect(ben.of("state")).toEqual([]);
    room.seed(ben, seed, revision(1));
    expect(ann.of("state")).toMatchObject([{ doc: { type: "doc" }, saverId: "Ben" }]);
  });

  it("moves saving to the person who types when the saver is idle or leaves, but not during a merge", () => {
    const { room, ann, ben } = openRoom();
    type(room, ann, 0);
    type(room, ben, 1);
    expect(ben.of("saver")).toEqual([]);
    now += 5_000;
    room.noteDocument({ revisionNumber: 2, isLocked: false });
    type(room, ben, 2);
    expect(ben.of("saver")).toEqual([]);
    room.include(ann, 3, revision(2));
    type(room, ben, 3);
    expect(ann.of("saver")).toEqual([{ type: "saver", id: "Ben" }]);
    room.leave(ben);
    expect(ann.of("saver").at(-1)).toEqual({ type: "saver", id: "Ann" });
  });

  it("ends a window that saved its last text and tells the others what the text has, until they include it", () => {
    const saves = new Map<string, DocumentLiveTypedSave>();
    const room = new DocumentLiveRoom(() => now, undefined, (id) => saves.get(id) ?? null);
    const [ann, ben, cat] = ["Ann", "Ben", "Cat"].map((name) => member(name));
    room.join(ann!);
    room.seed(ann!, { at: null, lineage: [], doc: { type: "doc" }, steps: [], clientIds: [], merges: [], savedVersion: null }, revision(1));
    room.join(ben!);
    type(room, ann!, 0);
    const { epoch } = ben!.of("state")[0]!;
    saves.set("other epoch", { epoch: randomUUID(), version: 1, windowId: "Ann", userId: ann!.peer.userId });
    saves.set("other person", { epoch, version: 1, windowId: "Ben", userId: ann!.peer.userId });
    saves.set("own", { epoch, version: 1, windowId: "Ann", userId: ann!.peer.userId });
    room.noteDocument({ revisionNumber: 2, revisionId: "other epoch", isLocked: false });
    room.noteDocument({ revisionNumber: 3, revisionId: "other person", isLocked: false });
    expect([ann, ben].map((who) => who!.close.mock.calls.length)).toEqual([0, 0]);
    room.noteDocument({ revisionNumber: 4, revisionId: "own", isLocked: false });
    expect(ann!.close).toHaveBeenCalled();
    room.noteDocument({ revisionNumber: 5, revisionId: "an agent's", isLocked: false });
    const typed = { revisionNumber: 4, version: 1, windowId: "Ann" };
    expect(ben!.of("changed").map((message) => message.typed)).toEqual([null, null, typed, typed]);
    room.include(ben!, 1, revision(5));
    room.noteDocument({ revisionNumber: 6, isLocked: false });
    room.join(cat!);
    expect(cat!.of("changed")).toEqual([{ type: "changed", revisionNumber: 6, typed: null }]);
  });

  it("remembers only the windows that closed last", () => {
    const saves = new Map<string, DocumentLiveTypedSave>();
    const room = new DocumentLiveRoom(() => now, undefined, (id) => saves.get(id) ?? null);
    const [ann, ben, cat] = ["Ann", "Ben", "Cat"].map((name) => member(name));
    for (const who of [cat!, ann!]) room.join(who);
    room.seed(cat!, { at: null, lineage: [], doc: { type: "doc" }, steps: [], clientIds: [], merges: [], savedVersion: null }, revision(1));
    room.join(ben!);
    for (const [version, who] of [ben!, ann!].entries()) room.receiveSteps(who, { type: "steps", version, steps: [{}], selection: null, isMerge: false });
    room.leave(ben!);
    for (let index = 0; index < DOCUMENT_LIVE_KEPT_CLOSED_WINDOWS; index += 1) {
      const visitor = member(`Visitor ${index}`);
      room.join(visitor);
      room.leave(visitor);
    }
    room.leave(ann!);
    const { epoch } = cat!.of("state")[0]!;
    for (const windowId of ["Ben", "Ann"]) saves.set(windowId, { epoch, version: 0, windowId, userId: windowId });
    room.noteDocument({ revisionNumber: 2, revisionId: "Ben", isLocked: false });
    room.noteDocument({ revisionNumber: 3, revisionId: "Ann", isLocked: false });
    expect(cat!.of("changed").map(({ typed }) => typed?.windowId ?? null)).toEqual([null, "Ann"]);
    const again = ["Ben", "Ann"].map((name) => member(name));
    for (const who of again) room.join(who);
    expect(again.map((who) => who.of("state")[0]?.receivedVersion)).toEqual([0, 2]);
  });

  it("credits people for what they typed since the last save, not for merges", () => {
    const { room, ann, ben } = openRoom();
    const { epoch } = ann.of("state")[0]!;
    type(room, ann, 0);
    type(room, ben, 1, true);
    expect(room.contributorsOf({ epoch, version: 2 })).toEqual(["Ann"]);
    room.include(null, 2, revision(2));
    type(room, ben, 2);
    expect(room.contributorsOf({ epoch, version: 3 })).toEqual(["Ben"]);
    expect(room.contributorsOf({ epoch: randomUUID(), version: 3 })).toBeNull();
  });

  it("keeps the credit for unsaved text over a restart", () => {
    const epoch = randomUUID();
    const room = new DocumentLiveRoom(() => now);
    const [ann, ben] = [member("Ann", { at: { epoch, version: 4 } }), member("Ben", { at: { epoch, version: 4 } })];
    room.join(ann);
    vi.advanceTimersByTime(2_000);
    const steps = [step, step, step];
    room.seed(ann, { at: ann.at, lineage: [], doc: { type: "doc" }, steps, clientIds: ["Cat", "Ben", "Ann"], merges: [false, false, false], savedVersion: 2 }, revision(1));
    room.join(ben);
    room.join(member("Cat"));
    const stamp = { epoch: ann.of("state")[0]!.epoch, version: 4 };
    expect(room.contributorsOf(stamp)).toEqual(["Ann", "Ben"]);
    room.include(null, 4, revision(2));
    expect(room.contributorsOf(stamp)).toEqual([]);
  });

  it("leaves the live text when only readers remain, and starts again with the next writer", () => {
    const { room, ann, ben } = openRoom();
    const reader = member("Reader", { canWrite: false });
    room.join(reader);
    room.leave(ann);
    expect(reader.of("reset")).toHaveLength(0);
    room.leave(ben);
    expect(reader.of("reset")).toHaveLength(1);
    expect(room.isSeeded).toBe(false);
    const cam = member("Cam");
    room.join(cam);
    expect(cam.of("seed")).toHaveLength(1);
  });

  it("lets a reader write as soon as they get the right", () => {
    const { room, ann, ben } = openRoom();
    const reader = member("Reader", { canWrite: false });
    room.join(reader);
    room.setCanWrite(reader, true);
    expect(reader.of("access")).toEqual([{ type: "access", canWrite: true }]);
    type(room, reader, 0);
    expect(reader.of("ack")).toHaveLength(1);

    const late = member("Late", { canWrite: false });
    room.join(late);
    for (const other of [ann, ben, reader]) room.leave(other);
    const again = member("Late", { canWrite: false });
    room.join(again);
    expect(again.of("seed")).toHaveLength(0);
    room.setCanWrite(again, true);
    expect(again.of("seed")).toHaveLength(1);
  });

  it("goes on from the most advanced window after a restart", () => {
    const epoch = randomUUID();
    const room = new DocumentLiveRoom(() => now);
    const [ann, ben, reader] = [member("Ann", { at: { epoch, version: 4 } }), member("Ben", { at: { epoch, version: 7 } }), member("Reader", { canWrite: false, at: { epoch, version: 9 } })];
    for (const who of [ann, ben, reader]) room.join(who);
    vi.advanceTimersByTime(2_000);
    expect([ann, ben, reader].map((who) => who.of("seed").length)).toEqual([0, 1, 0]);
    room.seed(ben, { at: ben.at, lineage: [], doc: { type: "doc" }, steps: [], clientIds: [], merges: [], savedVersion: null }, revision(1));
    expect(ben.of("state")[0]).toMatchObject({ version: 7, doc: null, lineage: [{ epoch, version: 7 }] });
    expect(ann.of("state")[0]).toMatchObject({ version: 7, doc: { type: "doc" } });
  });

  it("counts on from the saved text and sends it whole to windows of the earlier session", () => {
    const epoch = randomUUID();
    const room = new DocumentLiveRoom(() => now, () => ({ epoch, version: 4 }));
    const ann = member("Ann");
    room.join(ann);
    room.seed(ann, { at: null, lineage: [], doc: { type: "doc" }, steps: [], clientIds: [], merges: [], savedVersion: null }, revision(2));
    expect(ann.of("state")[0]).toMatchObject({ version: 4, doc: null, lineage: [{ epoch, version: 4 }] });
    type(room, ann, 4);
    for (const version of [2, 4, 5]) {
      const ben = member(`Ben ${version}`, { at: { epoch, version } });
      room.join(ben);
      expect(ben.of("state")[0]).toMatchObject({ version: 5, doc: { type: "doc" }, steps: [step] });
    }
  });

  describe("when a window saved its last text before the others were back", () => {
    const [before, windowId] = [randomUUID(), randomUUID()];
    const seed = { at: null, lineage: [], doc: { type: "doc" }, steps: [], clientIds: [], merges: [], savedVersion: null };
    const openWith = (save: Partial<DocumentLiveTypedSave> = {}) =>
      new DocumentLiveRoom(() => now, () => null, () => ({ epoch: before, version: 4, windowId, userId: "Ben", ...save }));

    it("starts from that text and says which window wrote it", () => {
      const room = openWith();
      const ben = member("Ben");
      room.join(ben);
      room.seed(ben, seed, revision(2));
      const ann = member("Ann", { at: { epoch: before, version: 6 } });
      room.join(ann);
      expect(ann.of("state")[0]).toMatchObject({ version: 5, doc: { type: "doc" }, lineage: [{ epoch: before, version: 4, windowId }] });
    });

    it("tells the window that starts the room where the text belongs", () => {
      const room = openWith();
      room.noteDocument({ revisionNumber: 2, revisionId: "revision-2", isLocked: false });
      const ann = member("Ann", { at: { epoch: before, version: 3 } });
      room.join(ann);
      vi.advanceTimersByTime(2_000);
      room.seed(ann, { ...seed, at: ann.at }, revision(1));
      expect(ann.of("changed").at(-1)).toMatchObject({ revisionNumber: 2, typed: { revisionNumber: 2, version: 3, windowId } });
    });

    it.each([["of another person", { userId: "Eve" }], ["from an unknown session", { epoch: randomUUID() }]])("ignores a text %s", (_, save) => {
      const room = openWith(save);
      const ann = member("Ann", { at: { epoch: before, version: 4 } });
      const ben = member("Ben", { at: { epoch: before, version: 4 } });
      ben.peer = { ...ben.peer, id: windowId };
      for (const who of [ann, ben]) room.join(who);
      vi.advanceTimersByTime(2_000);
      const first = [ann, ben].find((who) => who.of("seed").length > 0)!;
      room.seed(first, { ...seed, at: first.at }, revision(1));
      room.noteDocument({ revisionNumber: 2, revisionId: "revision-2", isLocked: false });
      expect(ann.of("changed").at(-1)).toMatchObject({ revisionNumber: 2, typed: null });
    });
  });

  it("tells a window that comes back which of its steps the room received", () => {
    const room = new DocumentLiveRoom(() => now);
    const [ann, ben] = [member("Ann"), member("Ben")];
    for (const who of [ann, ben]) room.join(who);
    room.seed(ann, { at: null, lineage: [], doc: { type: "doc" }, steps: [], clientIds: [], merges: [], savedVersion: null }, revision(1));
    room.receiveSteps(ann, { type: "steps", version: 0, steps: [{}, {}], selection: null, isMerge: false });
    const [annAgain, benAgain] = [ann, ben].map(({ peer, at }) => member(peer.id, { at }));
    for (const who of [annAgain!, benAgain!]) room.join(who);
    expect([annAgain!, benAgain!].map((who) => who.of("state")[0])).toMatchObject([{ receivedVersion: 2 }, { receivedVersion: 0 }]);
  });

  it("gives windows that were behind at a restart the steps that they missed", () => {
    const epoch = randomUUID();
    const room = new DocumentLiveRoom(() => now);
    const [ann, ben] = [member("Ann", { at: { epoch, version: 4 } }), member("Ben", { at: { epoch, version: 7 } })];
    for (const who of [ann, ben]) room.join(who);
    vi.advanceTimersByTime(2_000);
    const steps = [5, 6, 7].map((at) => ({ ...step, at }));
    room.seed(ben, { at: ben.at, lineage: [], doc: { type: "doc" }, steps, clientIds: ["Ann", "Ben", "Ben"], merges: [false, false, false], savedVersion: null }, revision(1));
    expect(ann.of("state")[0]).toMatchObject({ version: 7, doc: null, steps, clientIds: ["Ann", "Ben", "Ben"], savedVersion: 7 });
  });

  it("asks someone else when the first window does not answer", () => {
    const room = new DocumentLiveRoom(() => now);
    const [ann, ben] = [member("Ann"), member("Ben")];
    room.join(ann);
    room.join(ben);
    vi.advanceTimersByTime(11_000);
    expect(ann.close).toHaveBeenCalled();
    expect(ben.of("seed")).toHaveLength(1);
  });
});

describe("the live document socket", () => {
  const [companyId, documentId, ownerId] = [randomUUID(), randomUUID(), randomUUID()];
  let server: http.Server;
  let live: ReturnType<typeof setupDocumentLiveWebSocketServer>;

  beforeEach(async () => {
    authorizeUpgrade.mockResolvedValue({ companyId, actorId: "ann", actor: { type: "board", userId: "ann" } });
    access.readAccess.mockResolvedValue({ owner: { kind: "issue", id: ownerId }, canWrite: true });
    access.readHead.mockResolvedValue({ revisionNumber: 1, isLocked: false });
    access.readRevision.mockResolvedValue(revision(1));
    access.readPerson.mockResolvedValue({ name: "Ann", imageUrl: null });
    server = http.createServer();
    live = setupDocumentLiveWebSocketServer(server, {} as never, { deploymentMode: "local_trusted" });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  });
  afterEach(async () => {
    live.close();
    await new Promise((resolve) => server.close(resolve));
  });

  function connect(id = documentId) {
    const socket = new WebSocket(`ws://127.0.0.1:${(server.address() as AddressInfo).port}/api/companies/${companyId}/documents/${id}/live`);
    const received: DocumentLiveServerMessage[] = [];
    socket.on("message", (data) => received.push(JSON.parse(data.toString())));
    const opened = new Promise((resolve) => socket.on("open", resolve));
    const closed = new Promise<number>((resolve) => socket.on("close", resolve));
    const refused = new Promise<number | undefined>((resolve) => {
      socket.on("unexpected-response", (_request, response) => resolve(response.statusCode));
    });
    socket.on("error", () => undefined);
    const waitFor = (type: DocumentLiveServerMessage["type"]) =>
      vi.waitFor(() => expect(received.map((message) => message.type)).toContain(type), 3_000);
    const send = (message: object) => socket.send(JSON.stringify(message));
    const join = async () => {
      await opened;
      send({ type: "join", clientId: randomUUID(), schema: "1", mode: "editing", at: null });
    };
    return { received, opened, closed, refused, waitFor, send, join };
  }

  it("refuses people without access and closes when access ends", async () => {
    access.readAccess.mockResolvedValueOnce(null);
    expect(await connect().refused).toBe(403);
    authorizeUpgrade.mockResolvedValueOnce(null);
    expect(await connect().refused).toBe(403);

    const ann = connect();
    await ann.join();
    await ann.waitFor("seed");
    access.readAccess.mockResolvedValue(null);
    publishLiveEvent({ companyId, type: "activity.logged", payload: { entityId: ownerId } });
    ann.send({ type: "presence", version: 0, selection: null, mode: "editing" });
    expect(await ann.closed).toBe(1008);
  });

  it("takes and sends nothing after a permission change until access is checked again", async () => {
    const id = randomUUID();
    const [ann, ben] = [connect(id), connect(id)];
    await ann.join();
    await ann.waitFor("seed");
    ann.send({ type: "seed", at: null, lineage: [], doc: { type: "doc" }, steps: [], clientIds: [], merges: [], savedVersion: null, revisionId: randomUUID() });
    await ann.waitFor("state");
    await ben.join();
    await ben.waitFor("state");

    const checks: ((next: unknown) => void)[] = [];
    access.readAccess.mockImplementation(() => new Promise((resolve) => checks.push(resolve)));
    publishLiveEvent({ companyId, type: "activity.logged", payload: { entityId: randomUUID(), action: "record_database.updated" } });
    ben.send({ type: "steps", version: 0, steps: [step], selection: null, isMerge: false });
    await vi.waitFor(() => expect(checks).toHaveLength(1));
    checks[0]!({ owner: { kind: "record", id: ownerId }, canWrite: false });
    await ben.waitFor("rejected");
    expect(ben.received.at(-1)).toMatchObject({ type: "rejected", reason: "read_only" });

    ann.send({ type: "steps", version: 0, steps: [step], selection: null, isMerge: false });
    await vi.waitFor(() => expect(checks).toHaveLength(2));
    checks[1]!({ owner: { kind: "record", id: ownerId }, canWrite: true });
    await ann.waitFor("ack");
    publishLiveEvent({ companyId, type: "activity.logged", payload: { entityId: randomUUID(), action: "company_member.archived" } });
    const before = ben.received.length;
    ann.send({ type: "steps", version: 1, steps: [step], selection: null, isMerge: false });
    await vi.waitFor(() => expect(checks).toHaveLength(3));
    checks[2]!({ owner: { kind: "record", id: ownerId }, canWrite: true });
    await vi.waitFor(() => expect(checks).toHaveLength(4));
    checks[3]!(null);
    expect(await ben.closed).toBe(1008);
    expect(ben.received).toHaveLength(before);
  });

  it("connects two windows, announces other saves and refuses broken messages", async () => {
    const id = randomUUID();
    const [ann, ben] = [connect(id), connect(id)];
    await ann.join();
    await ann.waitFor("seed");
    ann.send({ type: "seed", at: null, lineage: [], doc: { type: "doc" }, steps: [], clientIds: [], merges: [], savedVersion: null, revisionId: randomUUID() });
    await ann.waitFor("state");
    await ben.join();
    await ben.waitFor("state");
    ann.send({ type: "steps", version: 0, steps: [step], selection: { anchor: 2, head: 2 }, isMerge: false });
    await ben.waitFor("steps");
    expect(ben.received.find(({ type }) => type === "steps")).toMatchObject({ version: 1, steps: [step], selection: { anchor: 2, head: 2 } });

    access.readHead.mockResolvedValue({ revisionNumber: 2, isLocked: false });
    publishLiveEvent({ companyId, type: "activity.logged", payload: { entityId: ownerId } });
    await ben.waitFor("changed");
    ben.send({ type: "steps", version: -1, steps: "no" });
    expect(await ben.closed).toBe(1007);
    await ann.waitFor("left");
  });

  it("lets nobody take the place of another person, but lets a window return", async () => {
    const id = randomUUID();
    const clientId = randomUUID();
    const join = { type: "join", clientId, schema: "1", mode: "editing", at: null };
    const ann = connect(id);
    await ann.opened;
    ann.send(join);
    await ann.waitFor("seed");
    const annId = ann.received.find((message) => message.type === "welcome")!.self.id;
    expect(annId).not.toBe(clientId);

    authorizeUpgrade.mockResolvedValue({ companyId, actorId: "ben", actor: { type: "board", userId: "ben" } });
    for (const guess of [annId, clientId]) {
      const ben = connect(id);
      await ben.opened;
      ben.send({ ...join, clientId: guess });
      await ben.waitFor("welcome");
      expect(ben.received[0]).toMatchObject({ peers: expect.arrayContaining([expect.objectContaining({ id: annId })]) });
    }
    expect(ann.received.map(({ type }) => type)).not.toContain("left");

    authorizeUpgrade.mockResolvedValue({ companyId, actorId: "ann", actor: { type: "board", userId: "ann" } });
    const returned = connect(id);
    await returned.opened;
    returned.send(join);
    await returned.waitFor("welcome");
    expect(returned.received.find((message) => message.type === "welcome")!.self.id).toBe(annId);
    expect(await ann.closed).toBe(4000);
  });

  it("limits how much text waits for an access check", async () => {
    const ann = connect(randomUUID());
    await ann.join();
    await ann.waitFor("seed");
    access.readAccess.mockImplementation(() => new Promise(() => undefined));
    publishLiveEvent({ companyId, type: "activity.logged", payload: { entityId: ownerId } });
    const steps = [{ stepType: "replace", text: "x".repeat(6 * 1024 * 1024) }];
    for (let count = 0; count < 3; count += 1) ann.send({ type: "steps", version: count, steps, selection: null, isMerge: false });
    expect(await ann.closed).toBe(1013);
  });
});
