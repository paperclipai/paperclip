import { describe, expect, it } from "vitest";
import { CREATE_AREA } from "./privileged-configuration.js";

describe("Areas & Responsibilities page", () => {
  // Cohort 19: the feature was enabled and its page open, but a company without areas shows "Add an area yourself".
  it.each(["New area", "Add an area yourself"])("recognizes the page by its create action: %s", name => expect(CREATE_AREA.name.test(name)).toBe(true));
  it.each(["New task", "New area…", "Create a new agent", ""])("does not take another control for the page: %s", name => expect(CREATE_AREA.name.test(name)).toBe(false));
});
