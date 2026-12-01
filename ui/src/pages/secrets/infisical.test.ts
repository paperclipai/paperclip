import { describe, expect, it } from "vitest";
import { infisicalDisplayPath, infisicalOriginLabel } from "./infisical";

describe("infisical labels", () => {
  it("shows the folder path and key name of a linked reference", () => {
    expect(infisicalOriginLabel("infisical://proj-1/prod/finance/MERCURY_API_TOKEN")).toBe(
      "From Infisical · /finance/MERCURY_API_TOKEN",
    );
    expect(infisicalDisplayPath("infisical://proj-1/prod/OPENAI_KEY")).toBe("/OPENAI_KEY");
  });

  it("ignores references from other providers", () => {
    expect(infisicalOriginLabel("arn:aws:secretsmanager:us-east-1:1:secret:x")).toBeNull();
    expect(infisicalOriginLabel(null)).toBeNull();
    expect(infisicalDisplayPath("infisical://proj-1/prod")).toBeNull();
  });
});
