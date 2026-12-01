import { describe, expect, it } from "vitest";
import {
  AGENT_ROOM_MAX_AGENT_TURNS,
  applyRoomComment,
  buildAgentRoomBrief,
  findAddressedRoomMembers,
} from "./agent-rooms.js";

const cos = { id: "11111111-1111-4111-8111-111111111111", name: "Chief of Staff" };
const pl = { id: "22222222-2222-4222-8222-222222222222", name: "Product Lead" };
const product = { id: "33333333-3333-4333-8333-333333333333", name: "Product" };
const members = [cos, pl];
const room = { members, leadAgentId: cos.id };
const human = (body: string) => ({ authorAgentId: null, authorUserId: "user-1", body });
const agent = (id: string, body: string) => ({ authorAgentId: id, authorUserId: null, body });

describe("findAddressedRoomMembers", () => {
  it("reads links and plain mentions in order of appearance", () => {
    const body = `@product lead what do you think, and [@Chief of Staff](agent://${cos.id}) too`;
    expect(findAddressedRoomMembers(body, members)).toEqual([pl.id, cos.id]);
  });

  it("prefers the longer name over a prefix", () => {
    expect(findAddressedRoomMembers("hey @Product Lead", [product, pl])).toEqual([pl.id]);
    expect(findAddressedRoomMembers("hey @Product, ok", [product, pl])).toEqual([product.id]);
  });

  it("ignores emails and non-members", () => {
    expect(findAddressedRoomMembers("mail ops@Product Lead.com", members)).toEqual([]);
    expect(findAddressedRoomMembers("[@Someone](agent://99999999-9999-4999-8999-999999999999)", members)).toEqual([]);
  });
});

describe("applyRoomComment", () => {
  const empty = { turnQueue: [], agentTurnsSinceHuman: 0 };

  it("sends an unaddressed message to the lead", () => {
    expect(applyRoomComment(empty, human("what should we ship?"), room)).toEqual({ turnQueue: [cos.id], agentTurnsSinceHuman: 0 });
  });

  it("queues addressed members in order and resets the loop guard", () => {
    const state = { turnQueue: [], agentTurnsSinceHuman: 3 };
    expect(applyRoomComment(state, human("@Product Lead then @Chief of Staff"), room))
      .toEqual({ turnQueue: [pl.id, cos.id], agentTurnsSinceHuman: 0 });
  });

  it("lets a member bring in another member", () => {
    const state = { turnQueue: [cos.id], agentTurnsSinceHuman: 0 };
    expect(applyRoomComment(state, agent(cos.id, `[@Product Lead](agent://${pl.id}) can you size it?`), room))
      .toEqual({ turnQueue: [pl.id], agentTurnsSinceHuman: 1 });
  });

  it("stops agents talking past the turn limit", () => {
    let state = { turnQueue: [cos.id], agentTurnsSinceHuman: 0 };
    for (let i = 0; i < AGENT_ROOM_MAX_AGENT_TURNS; i += 1) {
      const speaker = i % 2 === 0 ? cos : pl;
      const other = speaker === cos ? pl : cos;
      state = applyRoomComment(state, agent(speaker.id, `@${other.name} your turn`), room);
    }
    expect(state.turnQueue).toEqual([]);
    expect(state.agentTurnsSinceHuman).toBe(AGENT_ROOM_MAX_AGENT_TURNS);
  });

  it("ignores comments from outsiders", () => {
    const state = { turnQueue: [pl.id], agentTurnsSinceHuman: 1 };
    expect(applyRoomComment(state, agent("outsider", "@Chief of Staff hi"), room)).toBe(state);
  });
});

describe("buildAgentRoomBrief", () => {
  it("lists members with mention links and marks the lead", () => {
    const brief = buildAgentRoomBrief({ name: "Launch", topic: "Q1 launch", members, leadAgentId: pl.id });
    expect(brief).toContain(`[@Product Lead](agent://${pl.id}) (lead)`);
    expect(brief).toContain("Room topic: Q1 launch");
  });
});
