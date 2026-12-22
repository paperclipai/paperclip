import { describe, expect, it } from "vitest";
import { sessionCodec } from "./index.js";

describe("vibe_local sessionCodec", () => {
  it("round-trips sessionId, cwd, vibeHome, model and thinking", () => {
    const params = { sessionId: "session-1", cwd: "/tmp/work", vibeHome: "/tmp/vibe-home", model: "alias", thinking: "max" };
    const stored = sessionCodec.serialize(params);
    expect(stored).toEqual(params);
    expect(sessionCodec.deserialize(stored)).toEqual(params);
    expect(sessionCodec.getDisplayId?.(stored)).toBe("session-1");
  });

  it("accepts legacy key shapes and rejects empty state", () => {
    expect(sessionCodec.deserialize({ session_id: "s-1", workdir: "/w", vibe_home: "/h" })).toEqual({
      sessionId: "s-1",
      cwd: "/w",
      vibeHome: "/h",
    });
    expect(sessionCodec.deserialize(null)).toBeNull();
    expect(sessionCodec.deserialize({})).toBeNull();
    expect(sessionCodec.deserialize("session-1")).toBeNull();
    expect(sessionCodec.serialize(null)).toBeNull();
    expect(sessionCodec.getDisplayId?.(null)).toBeNull();
  });
});
