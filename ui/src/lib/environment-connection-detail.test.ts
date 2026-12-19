import { describe, expect, it } from "vitest";
import { environmentConnectionDetail } from "./environment-connection-detail";

describe("environmentConnectionDetail", () => {
  it("shows the host and user of an SSH environment", () => {
    expect(
      environmentConnectionDetail({ driver: "ssh", config: { host: "build.example.com", username: "deploy" } }),
    ).toBe("build.example.com · deploy");
  });

  it("falls back to placeholders when the SSH host or user is missing", () => {
    expect(environmentConnectionDetail({ driver: "ssh", config: {} })).toBe("SSH host · user");
  });

  it("shows nothing for other drivers", () => {
    expect(environmentConnectionDetail({ driver: "local", config: {} })).toBeNull();
    expect(
      environmentConnectionDetail({ driver: "sandbox", config: { provider: "e2b", template: "base" } }),
    ).toBeNull();
    expect(
      environmentConnectionDetail({ driver: "plugin", config: { pluginKey: "example.plugin", driverKey: "tasks" } }),
    ).toBeNull();
  });
});
