import { describe, expect, it } from "vitest";
import {
  agentMayEmailOutsideCompany,
  assertOutsideEmailSwitchChange,
  isCompanyEmailAddress,
  outsideCompanyRecipients,
} from "../services/email-outside-recipients.js";

describe("email outside the company", () => {
  it("treats only Veto's exact domains as inside", () => {
    expect(isCompanyEmailAddress("seb@tryveto.com")).toBe(true);
    expect(isCompanyEmailAddress("Ops <ops@VetoDefense.com>")).toBe(true);
    expect(isCompanyEmailAddress("x@mail.tryveto.com")).toBe(false);
    expect(isCompanyEmailAddress("x@tryveto.com.evil.test")).toBe(false);
    expect(isCompanyEmailAddress("tryveto.com")).toBe(false);
    expect(outsideCompanyRecipients(["a@tryveto.com", "B@Example.test", "b@example.test", undefined, ""]))
      .toEqual(["b@example.test"]);
  });

  it("keeps the switch off unless it is explicitly true", () => {
    expect(agentMayEmailOutsideCompany({})).toBe(false);
    expect(agentMayEmailOutsideCompany(null)).toBe(false);
    expect(agentMayEmailOutsideCompany({ canEmailOutsideCompany: "true" })).toBe(false);
    expect(agentMayEmailOutsideCompany({ canEmailOutsideCompany: true })).toBe(true);
  });

  it("lets only the board change the switch", () => {
    expect(() => assertOutsideEmailSwitchChange({}, { canEmailOutsideCompany: true }, true)).toThrow(/Only the board/);
    expect(() => assertOutsideEmailSwitchChange(null, { canEmailOutsideCompany: true }, true)).toThrow(/Only the board/);
    expect(() => assertOutsideEmailSwitchChange({ canEmailOutsideCompany: true }, { canEmailOutsideCompany: true }, true)).not.toThrow();
    expect(() => assertOutsideEmailSwitchChange({}, { canCreateAgents: true }, true)).not.toThrow();
    expect(() => assertOutsideEmailSwitchChange({}, { canEmailOutsideCompany: true }, false)).not.toThrow();
  });
});
