import { describe, expect, it } from "vitest";
import type { Db } from "@paperclipai/db";
import { assetService } from "../services/assets.js";

describe("assetService.getById", () => {
  it("answers missing for a malformed asset id without sending it to Postgres", async () => {
    const db = new Proxy({}, {
      get(_target, property) {
        throw new Error(`malformed asset id reached db.${String(property)}`);
      },
    }) as unknown as Db;
    for (const id of ["probe-not-a-uuid", "", "00000000-0000-0000-0000-00000000000g"]) {
      await expect(assetService(db).getById(id)).resolves.toBeNull();
    }
  });
});
