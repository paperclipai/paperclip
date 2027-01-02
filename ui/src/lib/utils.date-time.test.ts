import { describe, expect, it } from "vitest";
import { formatDate, formatDateTime, formatShortDate } from "./utils";

describe("formatDateTime", () => {
  // Local construction avoids assuming the test runner's timezone.
  const timestamp = new Date(2026, 8, 7, 13, 2, 54);

  it("preserves minute precision for existing callers", () => {
    expect(formatDateTime(timestamp)).toBe("Sep 7, 2026, 1:02 PM");
  });

  it("distinguishes activity in the same minute when seconds are requested", () => {
    expect(formatDateTime(timestamp, { includeSeconds: true })).toBe(
      "Sep 7, 2026, 1:02:54 PM",
    );
    expect(
      formatDateTime(new Date(2026, 8, 7, 13, 2, 55), { includeSeconds: true }),
    ).toBe("Sep 7, 2026, 1:02:55 PM");
  });

  it("formats serialized server timestamps identically to Date values", () => {
    expect(
      formatDateTime(timestamp.toISOString(), { includeSeconds: true }),
    ).toBe(formatDateTime(timestamp, { includeSeconds: true }));
  });
});

describe("date-only values", () => {
  function inTimeZone<T>(timeZone: string, run: () => T): T {
    const previousTz = process.env.TZ;
    process.env.TZ = timeZone;
    try {
      return run();
    } finally {
      if (previousTz === undefined) delete process.env.TZ;
      else process.env.TZ = previousTz;
    }
  }

  it("shows a YYYY-MM-DD value on its own calendar day in a western time zone", () => {
    inTimeZone("America/Los_Angeles", () => {
      expect(formatDate("2026-12-31")).toBe("Dec 31, 2026");
      expect(formatShortDate("2026-12-31")).toBe("Dec 31");
    });
  });

  it("keeps a full timestamp on the moment it describes", () => {
    inTimeZone("America/Los_Angeles", () => {
      expect(formatDate("2026-12-31T02:00:00.000Z")).toBe("Dec 30, 2026");
      expect(formatShortDate("2026-12-31T02:00:00.000Z")).toBe("Dec 30");
    });
  });
});
