// @vitest-environment jsdom
import { TextSelection } from "@tiptap/pm/state";
import { undo } from "@tiptap/pm/history";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mergeRemoteMarkdown } from "../review/suggestion-patches";
import { mergeDocuments } from "./collab";
import { TestClient, TestServer } from "./live-test-harness";
import { remoteCursors } from "./remote-cursors";

let clients: TestClient[] = [];
beforeEach(() => void vi.useFakeTimers());
afterEach(() => {
  for (const client of clients) client.leave();
  clients = [];
  vi.useRealTimers();
});

function open(server: TestServer, user: string, options?: ConstructorParameters<typeof TestClient>[2]) {
  const client = new TestClient(server, user, options);
  clients.push(client);
  return client;
}

const run = (ms = 1_000) => vi.advanceTimersByTimeAsync(ms);

describe("live documents", () => {
  it("bring two writers in one paragraph to the same text", async () => {
    const server = new TestServer("Hello world");
    server.delay = () => 30;
    const [ann, ben] = [open(server, "Ann"), open(server, "Ben")];
    await run();
    ann.typeAt(" big", "Hello");
    ben.typeAt("!", "world");
    await run();
    expect(ann.text).toBe("Hello big world!");
    expect(ben.text).toBe("Hello big world!");
  });

  describe.each([
    ["before its letters arrive", 0],
    ["while its letters are on the way", 45],
    ["after a part of them arrived", 75],
  ])("when a window closes %s", (_moment, wait) => {
    async function closeWhileTyping(others: string[]) {
      const server = new TestServer("One\n\nTwo");
      const windows = [...others, "Ann"].map((user) => open(server, user));
      await run();
      const ann = windows.at(-1)!;
      server.delay = () => 20;
      ann.typeAt(" first", "One");
      await run(30);
      ann.typeAt(" second", "first");
      await run(wait);
      ann.typeAt(" third", "second");
      const closed = ann.closePage();
      expect(closed.typed.body).toBe("One first second third\n\nTwo");
      return { server, closed, windows };
    }

    it("show its last words once in another open window", async () => {
      const { server, closed, windows: [ben] } = await closeWhileTyping(["Ben"]);
      ben!.typeAt(" ben", "Two");
      await run(100);
      server.saveTyped(closed);
      await run();
      expect(ben!.text).toBe("One first second third\n\nTwo ben");
      expect(ben!.conflicts).toBe(0);
    });

    it("show its last words once when the document is opened again", async () => {
      const { server, closed } = await closeWhileTyping([]);
      await run(100);
      server.saveTyped(closed);
      const again = open(server, "Ann");
      await run();
      expect(again.text).toBe("One first second third\n\nTwo");
      again.typeAt(" more", "third");
      await run();
      expect(server.save(again)).toBe(true);
      expect(server.latest.body).toBe("One first second third more\n\nTwo");
    });

    it("show its last words once when the document is opened before they are saved", async () => {
      const { server, closed } = await closeWhileTyping([]);
      const again = open(server, "Ann", { typed: closed.typed });
      await run();
      expect(again.text).toBe("One first second third\n\nTwo");
      server.saveTyped(closed);
      await run();
      expect(again.text).toBe("One first second third\n\nTwo");
    });
  });

  it("undo only the person's own change", async () => {
    const server = new TestServer("One\n\nTwo");
    const [ann, ben] = [open(server, "Ann"), open(server, "Ben")];
    await run();
    ann.typeAt(" a", "One");
    await run();
    ben.typeAt(" b", "Two");
    await run();
    undo(ann.editor.state, ann.editor.view.dispatch);
    await run();
    expect(ben.text).toBe("One\n\nTwo b");
  });

  it("show the other person's cursor and keep it in place", async () => {
    const server = new TestServer("One\n\nTwo");
    const [ann, ben] = [open(server, "Ann"), open(server, "Ben")];
    await run();
    ben.editor.view.focus();
    ben.focus();
    ben.editor.view.dispatch(ben.editor.state.tr.setSelection(TextSelection.create(ben.editor.state.doc, 7)));
    await run();
    expect([...remoteCursors(ann.editor.state).values()]).toMatchObject([{ label: "Ben", head: 7 }]);
    ann.typeAt("+++", "One");
    await run();
    expect([...remoteCursors(ann.editor.state).values()]).toMatchObject([{ head: 10 }]);
    ben.leave();
    await run();
    expect(remoteCursors(ann.editor.state).size).toBe(0);
  });

  it("keep what was typed while the connection was gone", async () => {
    const server = new TestServer("One\n\nTwo");
    const [ann, ben] = [open(server, "Ann"), open(server, "Ben")];
    await run();
    ann.isOffline = true;
    ann.socket!.drop();
    ann.typeAt(" offline", "One");
    ben.typeAt(" online", "Two");
    await run(5_000);
    ann.isOffline = false;
    window.dispatchEvent(new Event("online"));
    await run();
    expect(ann.text).toBe("One offline\n\nTwo online");
    expect(ben.text).toBe(ann.text);
  });

  it("go on after the server restarts, also with unsaved text", async () => {
    const server = new TestServer("One\n\nTwo");
    const [ann, ben] = [open(server, "Ann"), open(server, "Ben")];
    await run();
    ann.typeAt(" a", "One");
    await run();
    server.restart();
    ben.typeAt(" b", "Two");
    await run(5_000);
    expect(ann.text).toBe("One a\n\nTwo b");
    expect(ben.text).toBe(ann.text);
    expect(ann.session.isLive && ben.session.isLive).toBe(true);
  });

  it.each([12_000, 90_000])("keep unsaved words once when the server was away for %i ms", async (outage) => {
    const server = new TestServer("One\n\nTwo");
    const [ann, ben] = [open(server, "Ann"), open(server, "Ben")];
    await run();
    ann.typeAt(" ann", "One");
    ben.typeAt(" ben", "Two");
    await run();
    server.stop();
    await run(3_000);
    ann.typeAt(" away", "ann");
    ben.typeAt(" too", "ben");
    await run(outage - 3_000);
    expect([ann, ben].map(({ session }) => session.getSnapshot().status)).toEqual(["reconnecting", "reconnecting"]);
    server.isDown = false;
    ann.session.retry();
    await run(3_000);
    expect(server.save(ann)).toBe(true);
    await run(60_000);
    expect([ann.text, ben.text]).toEqual(Array(2).fill("One ann away\n\nTwo ben too"));
  });

  it("stop waiting for the live text when only the live connection fails", async () => {
    const server = new TestServer("One");
    const ann = open(server, "Ann");
    await run();
    ann.isOffline = true;
    ann.socket!.drop();
    await run(20_000);
    expect(ann.session.getSnapshot().status).toBe("off");
  });

  it("keep unsaved words once when a window opens again during a long outage", async () => {
    const server = new TestServer("One\n\nTwo");
    const [ann, ben] = [open(server, "Ann"), open(server, "Ben")];
    await run();
    ann.typeAt(" ann", "One");
    ben.typeAt(" ben", "Two");
    await run();
    server.stop();
    ben.typeAt(" too", "ben");
    const closed = ben.closePage();
    await run(20_000);
    server.isDown = false;
    ann.session.retry();
    await run(3_000);
    const again = open(server, "Ben", { typed: closed.typed });
    await run();
    expect([ann.text, again.text]).toEqual(Array(2).fill("One ann\n\nTwo ben too"));
  });

  it.each([1, 2, 3])("keep newer text when an older draft opens after a new start from a saved revision (%i letters saved)", async (saved) => {
    const server = new TestServer("One\n\nTwo");
    const ann = open(server, "Ann");
    await run();
    for (const letter of "abc".slice(0, saved)) {
      ann.typeAt(letter, "O");
      await run();
    }
    server.save(ann);
    ann.typeAt(" draft", "ne");
    const closed = ann.closePage();
    await run();
    server.closeEmptyRoom();
    const cat = open(server, "Cat");
    await run();
    const letters = "123".slice(0, saved);
    for (const letter of letters) {
      cat.typeAt(letter, "Two");
      await run();
    }
    const again = open(server, "Ann", { typed: closed.typed });
    await run();
    expect(again.text).toContain("ne draft");
    for (const letter of letters) expect(again.text).toContain(letter);
    expect(cat.text).toBe(again.text);
  });

  describe.each(["while the server is away", "before the other window is back", "after both are back"])("when one window reloads %s", (when) => {
    it.each([0, 20, 40, 60, 80, 100])("keep the other person's word once that the outage cut (%i ms)", async (wait) => {
      const server = new TestServer("One\n\nTwo");
      const ann = open(server, "Ann");
      const ben = open(server, "Ben");
      await run();
      server.delay = () => 20;
      const typeWord = async (word: string, from: number) => {
        for (let index = 0; index < word.length; index += 1) {
          const end = word.slice(0, index);
          ann.typeAt(word[index]!, from + index === 0 ? "One" : `${end.slice(-1) || "x"}`);
          ben.typeAt(word[index]!.toUpperCase(), from + index === 0 ? "Two" : `${end.slice(-1).toUpperCase() || "X"}`);
          await run(30);
        }
      };
      await typeWord("lark", 0);
      await run(wait);
      server.stop();
      ann.typeAt("vwx", "k");
      ben.typeAt("VWX", "K");
      await run(20_000);
      if (when !== "while the server is away") server.isDown = false;
      if (when === "after both are back") await run(6_000);
      if (when === "before the other window is back") ann.isOffline = true;
      const closed = ben.closePage();
      server.isDown = false;
      await run(40);
      server.saveTyped(closed);
      const again = open(server, "Ben");
      await run(100);
      ann.isOffline = false;
      await run(40_000);
      expect(ann.text).toBe("Onelarkvwx\n\nTwoLARKVWX");
      expect(again.text).toBe(ann.text);
      expect(ann.conflicts + again.conflicts).toBe(0);
    });
  });

  it.each([false, true])("send a long text typed while the connection was gone in few steps and keep undo (restart: %s)", async (isRestart) => {
    const server = new TestServer("One\n\nTwo");
    const ann = open(server, "Ann");
    const ben = open(server, "Ben");
    await run();
    server.delay = () => 20;
    ann.typeAt("sent", "One");
    await run(10);
    if (isRestart) server.stop();
    else {
      server.isDown = true;
      for (const socket of [...server.sockets]) socket.drop();
    }
    const typed = Array.from({ length: 600 }, (_, index) => String(index % 10)).join("");
    for (let index = 0; index < typed.length; index += 1) {
      ann.editor.view.dispatch(ann.editor.state.tr.insertText(typed[index]!, 8 + index));
      ben.editor.view.dispatch(ben.editor.state.tr.insertText(typed[index]!, ben.editor.state.doc.content.size - 1));
    }
    const before = server.room["version"];
    server.isDown = false;
    for (let index = 0; index < 100; index += 1) {
      ben.typeAt("b", "Two");
      await run(50);
    }
    const text = `Onesent${typed}\n\nTwo${"b".repeat(100)}${typed}`;
    await run(8_000);
    expect(ann.text).toBe(text);
    expect(ben.text).toBe(text);
    expect(server.room["version"] - before).toBeLessThan(150);
    ann.typeAt("X", "One");
    await run();
    undo(ann.editor.state, ann.editor.view.dispatch);
    await run();
    expect(ben.text).toBe(text);
    undo(ann.editor.state, ann.editor.view.dispatch);
    await run();
    expect(ann.text).toBe(`One\n\nTwo${"b".repeat(100)}${typed}`);
    expect(ben.text).toBe(ann.text);
  });

  it("keep text written inside a long deletion, and a new page setting, after a connection loss", async () => {
    const long = "0123456789".repeat(60);
    const server = new TestServer(`One${long}\n\nTwo`);
    const ann = open(server, "Ann");
    const ben = open(server, "Ben");
    await run();
    ann.socket!.drop();
    for (let position = 4 + long.length; position > 4; position -= 1) ann.editor.view.dispatch(ann.editor.state.tr.delete(position - 1, position));
    ben.editor.view.dispatch(ben.editor.state.tr.insertText("KEPT", 300));
    ben.editor.view.dispatch(ben.editor.state.tr.setDocAttribute("page", { ...ben.editor.state.doc.attrs.page, font: "serif" }));
    await run(40_000);
    for (const { editor } of [ann, ben]) {
      expect(editor.state.doc.textBetween(0, editor.state.doc.content.size, "|")).toBe("OneKEPT|Two");
      expect(editor.state.doc.attrs.page).toMatchObject({ font: "serif" });
    }
  });

  it.each([true, false])("keep a word sent just before a connection loss once when the room no longer has its steps (received: %s)", async (isReceived) => {
    const server = new TestServer("I like ");
    const ann = open(server, "Ann");
    const ben = open(server, "Ben");
    await run();
    server.delay = () => 20;
    ann.editor.view.dispatch(ann.editor.state.tr.insertText(" cat", ann.editor.state.doc.content.size - 1));
    await run(isReceived ? 30 : 5);
    ann.isOffline = true;
    ann.socket!.drop();
    await run(40);
    ben.editor.view.dispatch(ben.editor.state.tr.insertText(isReceived ? "fish" : " catfish", ben.editor.state.doc.content.size - 1));
    await run(200);
    const { room } = server;
    Object.assign(room, { doc: ben.editor.state.doc.toJSON(), docVersion: room["version"], log: [], logStart: room["version"] });
    ann.isOffline = false;
    await run(40_000);
    expect(ann.text).toBe(ben.text);
    expect([...ann.text.matchAll(/cat/g)]).toHaveLength(isReceived ? 1 : 2);
  });

  it.each(["a full merge", "a saved revision", "an accepted suggestion"])("keep the space that someone just typed when %s arrives", async (kind) => {
    const server = new TestServer("One\n\nTwo");
    const ann = open(server, "Ann");
    const ben = open(server, "Ben");
    await run();
    if (kind === "a full merge") {
      ann.isOffline = true;
      ann.socket!.drop();
    }
    const { view } = ann.editor;
    view.dispatch(ann.editor.state.tr.setSelection(TextSelection.create(ann.editor.state.doc, 4)));
    for (const letter of " cat ") ann.typeAt(letter, null);
    if (kind === "a full merge") {
      ben.typeAt(" ben", "Two");
      await run(200);
      const { room } = server;
      Object.assign(room, { doc: ben.editor.state.doc.toJSON(), docVersion: room["version"], log: [], logStart: room["version"] });
      ann.isOffline = false;
    } else {
      await run();
      if (kind === "a saved revision") server.saveOutside("The One\n\nTwo");
      else ann.session.changeText("The One cat\n\nTwo");
    }
    await run(40_000);
    for (const letter of "dog") ann.typeAt(letter, null);
    await run();
    expect(ann.text).toContain("One cat dog");
    expect(ben.text).toBe(ann.text);
  });

  it("leave a space out that someone removed, or that a chosen revision does not have", async () => {
    const server = new TestServer("```\nx x\n```\n\nOne");
    const ann = open(server, "Ann", { autoMerge: false });
    await run();
    const placeCursor = (position: number) => ann.editor.view.dispatch(ann.editor.state.tr.setSelection(TextSelection.create(ann.editor.state.doc, position)));
    placeCursor(3);
    server.saveOutside("```\nxx\n```\n\nOne");
    await run();
    ann.session.mergeRevision(server.latest);
    await run();
    expect(ann.text).toBe(server.latest.body);
    placeCursor(ann.editor.state.doc.content.size - 1);
    ann.typeAt(" ", null);
    server.saveOutside("```\nxx\n```\n\nThe One");
    await run();
    ann.session.replaceWith(server.latest);
    await run();
    expect(ann.editor.state.doc.lastChild!.textContent).toBe("The One");
  });

  it("keep two words typed at the same place when one starts with the other", () => {
    const { schema } = open(new TestServer("I like "), "Ann").editor;
    const doc = (text: string) => schema.node("doc", null, [schema.node("paragraph", null, [schema.text(text)])]);
    expect(mergeRemoteMarkdown("I like ", "I like cat", "I like catfish", null)).toBeNull();
    const { textContent } = mergeDocuments(doc("I like "), doc("I like cat"), doc("I like catfish"));
    expect(textContent.replace("catfish", "")).toContain("cat");
  });

  it("keep a word once when its confirmation was lost before a restart", async () => {
    const server = new TestServer("One\n\nTwo");
    const [ann, ben] = [open(server, "Ann"), open(server, "Ben")];
    await run();
    server.delay = () => 50;
    ann.typeAt(" a", "One");
    await run(120);
    expect(ben.text).toBe("One a\n\nTwo");
    ann.typeAt(" b", "a");
    await run(75);
    ann.socket!.drop();
    server.restart();
    await run(5_000);
    expect(ann.text).toBe("One a b\n\nTwo");
    expect(ben.text).toBe(ann.text);
  });

  it("keep both people's words when they rewrote the same line apart from each other", async () => {
    const server = new TestServer("Second paragraph that is a bit longer than the first one.");
    const [ann, ben] = [open(server, "Ann"), open(server, "Ben")];
    await run();
    ann.isOffline = true;
    ann.socket!.drop();
    ann.typeAt(" red green ", "bit lon");
    ben.typeAt(" blue ", "bit l");
    ben.typeAt(" black white pink ", "onger ");
    await run(20_000);
    ann.isOffline = false;
    window.dispatchEvent(new Event("online"));
    await run(2_000);
    for (const word of ["red", "green", "blue", "black", "white", "pink"]) expect(ann.text).toContain(word);
    expect(ben.text).toBe(ann.text);
  });

  it.each([0, 1, 2, 3, 4, 5, 6, 7])("keep each person's letters together when they type at the same place (order %i)", async (order) => {
    const server = new TestServer("One");
    const people = [open(server, "Ann"), open(server, "Ben")];
    await run();
    server.delay = () => 40;
    const typed = [[..." abcdefgh"], [..." ABCDEFGH"]];
    const hasStarted = [false, false];
    for (let turn = 0; typed.some(({ length }) => length > 0); turn += 1) {
      const index = (turn * (order + 3) + (turn >> (order % 4))) % 2;
      const letter = typed[index]!.shift();
      if (!letter) {
        typed.forEach((rest, other) => rest.splice(0).forEach((left) => people[other]!.typeAt(left, null)));
        break;
      }
      const { editor } = people[index]!;
      if (!hasStarted[index]) editor.commands.setTextSelection(editor.state.doc.content.size - 1);
      hasStarted[index] = true;
      people[index]!.typeAt(letter, null);
      await run((turn * 13 + order * 7) % 35);
    }
    await run(2_000);
    const [ann, ben] = people.map(({ text }) => text);
    expect(ann).toBe(ben);
    expect(ann).toContain("abcdefgh");
    expect(ann).toContain("ABCDEFGH");
  });

  it.each([1, 2, 3, 4, 5])("keep a space typed just before the connection was ready (%i)", async (typedFirst) => {
    const server = new TestServer("One");
    const ann = open(server, "Ann");
    await run();
    server.delay = () => typedFirst * 25;
    const ben = open(server, "Ben");
    ben.editor.commands.setTextSelection(ben.editor.state.doc.content.size - 1);
    for (const letter of " a b c d e f") {
      ben.typeAt(letter, null);
      await run(20);
    }
    await run(2_000);
    expect(ben.text).toBe("One a b c d e f");
    expect(ann.text).toBe(ben.text);
  });

  it("keep a space that the other person types while a window opens", async () => {
    const server = new TestServer("One\n\nTwo");
    const ann = open(server, "Ann");
    await run();
    ann.typeAt(" ", "Two");
    await run();
    const ben = open(server, "Ben");
    await run();
    ann.typeAt("a", "Two ");
    await run();
    expect(ann.text).toBe("One\n\nTwo a");
    expect(ben.text).toBe(ann.text);
  });

  it("keep the caret behind text that was typed before the connection was ready", async () => {
    const server = new TestServer("One");
    const ann = open(server, "Ann");
    await run();
    server.delay = () => 100;
    const ben = open(server, "Ben");
    ben.editor.commands.setTextSelection(ben.editor.state.doc.content.size - 1);
    ann.typeAt(" ann", "One");
    for (const letter of " ben was here") {
      ben.typeAt(letter, null);
      await run(30);
    }
    await run(2_000);
    expect(ben.text).toContain("ben was here");
    expect(ann.text).toBe(ben.text);
  });

  it("merge a revision that an agent saved, once", async () => {
    const server = new TestServer("One\n\nTwo");
    const [ann, ben] = [open(server, "Ann"), open(server, "Ben")];
    await run();
    ben.typeAt(" typed", "Two");
    await run();
    server.saveOutside("One from the agent\n\nTwo");
    await run();
    expect(ann.text).toBe("One from the agent\n\nTwo typed");
    expect(ben.text).toBe(ann.text);
    expect(ann.base.revisionId).toBe(server.latest.id);
  });

  it("credit text typed before a restart or while an agent saves", async () => {
    const server = new TestServer("One\n\nTwo");
    const [ann, ben] = [open(server, "Ann"), open(server, "Ben")];
    await run();
    ben.typeAt(" b", "Two");
    await run();
    server.restart();
    await run(5_000);
    const contributors = () => server.room.contributorsOf(ann.session.confirmed()!.stamp);
    expect(contributors()).toEqual(["Ben"]);
    server.save(ann);
    server.saveOutside("One from the agent\n\nTwo b");
    await run(0);
    expect(contributors()).toEqual([]);
    ann.typeAt(" a", "One");
    server.saveOutside("One from the agent\n\nTwo b again");
    await run();
    expect(ann.text).toContain(" a");
    expect(contributors()).toEqual(["Ann"]);
  });

  it("do not credit the window that merged an agent's text before a restart", async () => {
    const server = new TestServer("One\n\nTwo");
    const [ann] = [open(server, "Ann"), open(server, "Ben")];
    await run();
    server.saveOutside("One from the agent\n\nTwo");
    await run();
    expect(ann.text).toBe("One from the agent\n\nTwo");
    server.restart();
    await run(5_000);
    expect(server.room.contributorsOf(ann.session.confirmed()!.stamp)).toEqual([]);
  });

  it("let one person save for everyone and credit all writers", async () => {
    const server = new TestServer("One\n\nTwo");
    const [ann, ben] = [open(server, "Ann"), open(server, "Ben")];
    await run();
    ann.typeAt(" a", "One");
    ben.typeAt(" b", "Two");
    await run();
    expect([ann, ben].filter(({ session }) => session.getSnapshot().isSaver)).toEqual([ann]);
    expect(server.room.contributorsOf(ann.session.confirmed()!.stamp)).toEqual(["Ann", "Ben"]);
    server.save(ann);
    await run();
    expect(ben.base).toEqual({ body: "One a\n\nTwo b", revisionId: server.latest.id });
    expect(server.room.contributorsOf(ann.session.confirmed()!.stamp)).toEqual([]);
    ann.leave();
    await run();
    expect(ben.session.getSnapshot()).toMatchObject({ isSaver: true, peers: [] });
  });

  it("add an unsaved draft to the live text", async () => {
    const server = new TestServer("One\n\nTwo");
    const ann = open(server, "Ann");
    await run();
    ann.typeAt(" a", "One");
    await run();
    const ben = open(server, "Ben", { draft: "One\n\nTwo\n\nDraft" });
    await run();
    expect(ann.text).toBe("One a\n\nTwo\n\nDraft");
    expect(ben.text).toBe(ann.text);
  });

  it("never take steps from someone who can only read", async () => {
    const server = new TestServer("One");
    const ann = open(server, "Ann");
    await run();
    const ben = open(server, "Ben", { canWrite: false, mode: "viewing" });
    await run();
    ben.typeAt(" no", "One");
    ann.typeAt("!", "One");
    await run();
    expect(ann.text).toBe("One!");
  });

  it("share the text of a reader who gets the right to write", async () => {
    const server = new TestServer("One\n\nTwo");
    const ann = open(server, "Ann");
    await run();
    const ben = open(server, "Ben", { canWrite: false });
    await run();
    ben.socket!.setCanWrite(true);
    await run();
    ben.typeAt(" ben", "One");
    await run();
    expect(ann.text).toBe("One ben\n\nTwo");
  });
});
