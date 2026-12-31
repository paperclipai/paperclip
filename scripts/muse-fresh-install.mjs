import { buildFreshMuseInstallation } from "../server/src/services/muse-fresh-install.ts";

const args = process.argv.slice(2);
const installation = args.length === 5 ? await buildFreshMuseInstallation(...args) : null;
if (!installation) {
  console.error("Usage: node scripts/muse-fresh-install.mjs <https-origin> <binding-uuid> <generation> <company-uuid> <agent-uuid>");
  process.exit(2);
}
console.log(installation);
