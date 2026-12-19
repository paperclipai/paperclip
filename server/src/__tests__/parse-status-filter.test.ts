import { describe, expect, it } from "vitest";
import { ISSUE_DISPLAY_STATUSES, ISSUE_STATUSES } from "@paperclipai/shared";
import { HttpError } from "../errors.ts";
import { parseStatusFilter } from "../services/issues.ts";
import { parseDisplayStatusFilter } from "../services/issue-status-filter.ts";

/**
 * Unit tests for the helper introduced in https://github.com/paperclipai/paperclip/issues/4628
 *
 * Express's default `qs` parser binds repeated query keys (`?status=todo&status=in_progress`)
 * to a `string[]`, but `services/issues.ts` previously called `.split(",")`
 * unconditionally and crashed with a 500. `parseStatusFilter` normalizes all
 * shapes the route can legitimately receive:
 *   - `undefined`
 *   - single string  (`?status=todo`)
 *   - comma-separated string (`?status=todo,in_progress`)
 *   - string array (`?status=todo&status=in_progress`)
 *   - mixed array+CSV (`?status=todo,in_progress&status=done`)
 */

describe("parseStatusFilter", () => {
  it("returns [] for undefined", () => {
    expect(parseStatusFilter(undefined)).toEqual([]);
  });

  it("returns [] for empty string", () => {
    expect(parseStatusFilter("")).toEqual([]);
  });

  it("returns single-element array for a single status", () => {
    expect(parseStatusFilter("todo")).toEqual(["todo"]);
  });

  it("splits comma-separated values (preserves prior CSV behavior)", () => {
    expect(parseStatusFilter("todo,in_progress,done")).toEqual([
      "todo",
      "in_progress",
      "done",
    ]);
  });

  it("accepts string[] from repeated query keys (the bug fix)", () => {
    expect(parseStatusFilter(["todo", "in_progress"])).toEqual([
      "todo",
      "in_progress",
    ]);
  });

  it("flattens mixed array + CSV (?status=todo,in_progress&status=done)", () => {
    expect(parseStatusFilter(["todo,in_progress", "done"])).toEqual([
      "todo",
      "in_progress",
      "done",
    ]);
  });

  it("trims surrounding whitespace", () => {
    expect(parseStatusFilter(" todo ")).toEqual(["todo"]);
    expect(parseStatusFilter(" todo , in_progress ")).toEqual(["todo", "in_progress"]);
  });

  it("filters out empty entries from trailing/extra commas", () => {
    expect(parseStatusFilter("todo,")).toEqual(["todo"]);
    expect(parseStatusFilter(",")).toEqual([]);
    expect(parseStatusFilter(",,todo,,")).toEqual(["todo"]);
  });

  it("does not mutate caller-supplied arrays", () => {
    const input: readonly string[] = ["todo", "in_progress"];
    const out = parseStatusFilter(input);
    expect(out).not.toBe(input);
    expect(input).toEqual(["todo", "in_progress"]);
  });

  it("handles hostile non-string entries inside an array via type-defensive guard", () => {
    // The TypeScript signature forbids this, but Express casts hide a lot at
    // runtime — confirm we don't throw if a stray non-string slips in.
    const out = parseStatusFilter([
      "todo",
      // @ts-expect-error intentional: simulate a route-layer cast slipping a non-string through
      42,
      "done",
    ]);
    expect(out).toEqual(["todo", "done"]);
  });
});

const catchError = (parse: () => unknown) => {
  try {
    parse();
  } catch (error) {
    return error;
  }
  return null;
};

describe("parseStatusFilter – unknown statuses", () => {
  it.each(ISSUE_STATUSES)("accepts the known status %s", (status) => {
    expect(parseStatusFilter(status)).toEqual([status]);
  });

  it("rejects monitoring, which is only a display status", () => {
    expect(catchError(() => parseStatusFilter("monitoring"))).toMatchObject({ status: 400 });
  });

  it.each([
    ["a single unknown status", "not_a_status"],
    ["a case mismatch", "TODO"],
    ["an unknown status inside an array", ["todo", "xyzzy"]],
    ["an unknown status inside a CSV string", "done,not_real"],
    ["an unknown status inside a CSV array entry", ["todo", "done,not_real"]],
  ] as const)("throws HttpError(400) for %s", (_case, input) => {
    expect(catchError(() => parseStatusFilter(input))).toMatchObject({ status: 400 });
  });

  it("throws an HttpError", () => {
    expect(catchError(() => parseStatusFilter("not_a_status"))).toBeInstanceOf(HttpError);
  });

  it("names only the unknown values", () => {
    expect(catchError(() => parseStatusFilter(["todo", "done,bogus", "nope"]))).toMatchObject({
      message: "Unknown issue status: bogus, nope",
    });
  });

  it("lists the allowed statuses", () => {
    expect(catchError(() => parseStatusFilter("bogus"))).toMatchObject({
      details: { allowed: ISSUE_STATUSES },
    });
  });
});

describe("parseDisplayStatusFilter", () => {
  it.each(ISSUE_DISPLAY_STATUSES)("accepts the known display status %s", (status) => {
    expect(parseDisplayStatusFilter(status)).toEqual([status]);
  });

  it("returns [] for undefined", () => {
    expect(parseDisplayStatusFilter(undefined)).toEqual([]);
  });

  it("parses repeated and comma-separated values", () => {
    expect(parseDisplayStatusFilter(["monitoring,todo", "blocked"])).toEqual([
      "monitoring",
      "todo",
      "blocked",
    ]);
  });

  it("throws HttpError(400) for an unknown display status", () => {
    expect(catchError(() => parseDisplayStatusFilter(["monitoring", "bogus"]))).toMatchObject({
      status: 400,
    });
  });

  it("names only the unknown values", () => {
    expect(catchError(() => parseDisplayStatusFilter(["monitoring", "bogus"]))).toMatchObject({
      message: "Unknown issue display status: bogus",
    });
  });

  it("lists the allowed display statuses", () => {
    expect(catchError(() => parseDisplayStatusFilter("bogus"))).toMatchObject({
      details: { allowed: ISSUE_DISPLAY_STATUSES },
    });
  });
});

describe("parseStatusFilter (services barrel export)", () => {
  it("is re-exported from the services barrel", async () => {
    const mod = await import("../services/index.ts");
    expect(mod.parseStatusFilter).toBe(parseStatusFilter);
  });
});
