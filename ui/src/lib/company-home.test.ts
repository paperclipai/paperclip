import { describe, expect, it } from "vitest";
import { HOME_PATH, resolveCompanyHomePath } from "./company-home";

describe("resolveCompanyHomePath", () => {
  it("is Home while Responsibilities is off", () => {
    expect(resolveCompanyHomePath({ enabled: false, loaded: true })).toBe(HOME_PATH);
  });

  it("stays Home while Responsibilities is on (it is its own page now)", () => {
    expect(resolveCompanyHomePath({ enabled: true, loaded: true })).toBe(HOME_PATH);
  });

  it("is unknown while the flag is loading, so callers wait instead of redirecting twice", () => {
    expect(resolveCompanyHomePath({ enabled: false, loaded: false })).toBeNull();
    expect(resolveCompanyHomePath({ enabled: true, loaded: false })).toBeNull();
  });
});
