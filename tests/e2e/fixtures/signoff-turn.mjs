import { existsSync, writeFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";

const marker = process.argv[2];
const runId = process.env.PAPERCLIP_RUN_ID;
if (!marker || !runId) throw new Error("Missing signoff turn context");
writeFileSync(marker, runId, { flag: "wx" });
const deadline = Date.now() + 45_000;
while (existsSync(marker)) {
  if (Date.now() >= deadline) throw new Error("Signoff decision did not arrive");
  await delay(50);
}
