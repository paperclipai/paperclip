import { execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { expect, it, vi } from "vitest";
import { buildFreshMuseSetupInstruction, buildMuseSetupInstruction } from "./muse-setup.js";

const origin = "https://paperclip.example.test";
const binding = "50000000-0000-4000-8000-000000000001";
const ticket = "synthetic-once-only-ticket";
const scope = {
  companyId: "50000000-0000-4000-8000-000000000002",
  companyName: "Owner's team",
  agentId: "50000000-0000-4000-8000-000000000003",
  agentName: 'Research "assistant"',
};

it("pairs the ordinary Muse consent with exactly the offline fresh v11 installer", async () => {
  const ordinary = await buildMuseSetupInstruction(origin, ticket, binding, scope);
  const fresh = await buildFreshMuseSetupInstruction(origin, ticket, binding, scope, 3);
  const installer = execFileSync(process.execPath, [
    fileURLToPath(new URL("../../../scripts/muse-fresh-install.mjs", import.meta.url)),
    origin, binding, "3", scope.companyId, scope.agentId,
  ], { encoding: "utf8", timeout: 5000 });
  expect(ordinary).toContain("/assets/10/");
  expect(fresh).toBe(ordinary.split("\n\n", 3).join("\n\n") + "\n\n" + installer.trimEnd());
  expect(fresh.match(/credentials\.request_api_access/g)).toHaveLength(1);
  expect(fresh.match(/pairing_ticket=synthetic-once-only-ticket/g)).toHaveLength(1);
  expect(fresh).toContain(JSON.stringify({ ...scope, bindingId: binding }));
  expect(fresh).toContain("manifest.json 55105b19a687eea52190a6bcb34feb32c1f859afb3f04ef667d873c37b7e1202");
  expect(fresh).toContain("generation 3, support for 11");
  expect(fresh).not.toMatch(/\/assets\/10\/|\/v10\//);
});

it("asks before scheduling one shared wake task and never replaces the user's own tasks", async () => {
  const prompt = await buildMuseSetupInstruction(origin, ticket, binding, scope);
  const step = prompt.slice(prompt.indexOf("Muse's computer shuts down when idle"), prompt.indexOf("End the installation turn"));
  expect(step).toContain("keep it unchanged, because one schedule covers every Paperclip connection");
  expect(step).toContain("enable the disabled task instead of creating a second one");
  expect(step).toContain("If they differ, tell the user and change it only if they agree");
  expect(step).toContain("runs about 180 times a day");
  expect(step.indexOf("Ask them to agree")).toBeLessThan(step.indexOf("Only if none exists, create one scheduled task"));
  expect(step).toContain("every 8 minutes");
  expect(step).toContain("Never remove or change their other scheduled tasks");
  expect(step).toContain("If the user declines or this fails, continue setup");
  expect(step).not.toContain(ticket);
});

it("refuses to create a fresh setup instruction for a changed release asset", async () => {
  const read = vi.spyOn(fs, "readFile").mockResolvedValueOnce(Buffer.from("changed file"));
  try {
    await expect(buildFreshMuseSetupInstruction(origin, ticket, binding, scope, 3))
      .rejects.toThrow("Local Muse files do not match the v11 release");
  } finally {
    read.mockRestore();
  }
});

it("rejects unsafe installation arguments on the server before issuing instructions", async () => {
  await expect(buildFreshMuseSetupInstruction(origin + "/another-path", ticket, binding, scope, 3)).rejects.toThrow();
  await expect(buildFreshMuseSetupInstruction(origin, ticket, binding + "-2", scope, 3)).rejects.toThrow();
  await expect(buildFreshMuseSetupInstruction(origin, ticket, binding, scope, 0)).rejects.toThrow();
});
