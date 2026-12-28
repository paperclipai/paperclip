import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { logCheck } from "../checks/log-check.js";
import type { ServiceManager, ServiceManagerDetection } from "../services/service-manager.js";

const ORIGINAL_ENV = { ...process.env };
const PAPERCLIP_HOME = path.resolve("/paperclip-home");
const CONFIG_PATH = path.resolve("/elsewhere/config.json");

function detection(installed: boolean): ServiceManagerDetection {
  const manager = { status: async () => ({ installed }) } as unknown as ServiceManager;
  return { supported: true, manager };
}

describe("doctor server logs check", () => {
  beforeEach(() => {
    process.env = { ...ORIGINAL_ENV };
    process.env.PAPERCLIP_HOME = PAPERCLIP_HOME;
    delete process.env.PAPERCLIP_INSTANCE_ID;
    delete process.env.PAPERCLIP_SERVICE_MANAGED;
  });

  afterEach(() => {
    process.env = { ...ORIGINAL_ENV };
  });

  it("names the command that reads the logs of an installed service", async () => {
    const result = await logCheck(CONFIG_PATH, async () => detection(true));

    expect(result.status).toBe("pass");
    expect(result.message).toContain("`paperclipai service logs --instance default`");
  });

  it("uses the instance from the environment for a config file outside the instances", async () => {
    process.env.PAPERCLIP_INSTANCE_ID = "team-a";

    const result = await logCheck(CONFIG_PATH, async () => detection(true));

    expect(result.message).toContain("`paperclipai service logs --instance team-a`");
  });

  it("uses the instance that owns the config file", async () => {
    const detect = vi.fn(async () => detection(true));

    const result = await logCheck(path.join(PAPERCLIP_HOME, "instances", "team-a", "config.json"), detect);

    expect(detect).toHaveBeenCalledWith("team-a");
    expect(result.message).toContain("`paperclipai service logs --instance team-a`");
  });

  it("names the default instance when the environment selects another one", async () => {
    process.env.PAPERCLIP_INSTANCE_ID = "team-a";
    const configPath = path.join(PAPERCLIP_HOME, "instances", "default", "config.json");

    const result = await logCheck(configPath, async () => detection(true));

    expect(result.message).toContain("`paperclipai service logs --instance default`");
  });

  it.each([
    ["the service is not installed", detection(false)],
    ["services are not supported", { supported: false, reason: "unsupported" } as const],
  ])("points at standard output when %s", async (_case, detected) => {
    const result = await logCheck(CONFIG_PATH, async () => detected);

    expect(result.message).toContain("standard output");
    expect(result.message).not.toContain("service logs");
  });

  it("does not query the service manager from inside the managed service", async () => {
    process.env.PAPERCLIP_SERVICE_MANAGED = "1";
    const detect = vi.fn();

    const result = await logCheck(CONFIG_PATH, detect);

    expect(detect).not.toHaveBeenCalled();
    expect(result.message).toContain("`paperclipai service logs --instance default`");
  });
});
