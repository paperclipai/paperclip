import { describe, expect, it } from "vitest";
import type { Db } from "@paperclipai/db";
import { canActorReadApproval } from "../services/authorization.js";

describe("canActorReadApproval", () => {
  it("answers unreadable for a malformed approval id without sending it to Postgres", async () => {
    const db = new Proxy({}, {
      get(_target, property) {
        throw new Error(`malformed approval id reached db.${String(property)}`);
      },
    }) as unknown as Db;
    const actor = { type: "board", userId: "user-a", source: "session", isInstanceAdmin: false, companyIds: [] } as const;
    for (const id of ["probe-not-a-uuid", "", "00000000-0000-0000-0000-00000000000g", "a free-text value with spaces"]) {
      await expect(canActorReadApproval(db, actor, id)).resolves.toBe(false);
    }
  });
});
