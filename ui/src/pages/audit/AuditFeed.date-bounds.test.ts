import { describe, expect, it } from "vitest";
import { toEndIso as toEndIsoProduction, toStartIso as toStartIsoProduction } from "./AuditFeed.production";
import { toEndIso, toStartIso } from "./AuditFeed";

describe("audit date filter bounds", () => {
  it("covers a picked day on the browser's local calendar", () => {
    const previousTz = process.env.TZ;
    process.env.TZ = "America/Los_Angeles";
    try {
      expect(toStartIso("2026-12-23")).toBe("2026-12-23T08:00:00.000Z");
      expect(toEndIso("2026-12-23")).toBe("2026-12-24T07:59:59.999Z");
      expect(toStartIsoProduction("2026-12-23")).toBe("2026-12-23T08:00:00.000Z");
      expect(toEndIsoProduction("2026-12-23")).toBe("2026-12-24T07:59:59.999Z");
      expect(toStartIso("")).toBeUndefined();
      expect(toEndIso("")).toBeUndefined();
    } finally {
      if (previousTz === undefined) delete process.env.TZ;
      else process.env.TZ = previousTz;
    }
  });
});
