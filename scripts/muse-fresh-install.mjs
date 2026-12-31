import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";

const [origin, binding, generation, company, agent] = process.argv.slice(2);
const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;
if (
  process.argv.length !== 7 ||
  !/^https:\/\/[a-z0-9.-]+(?::[0-9]+)?$/.test(origin) ||
  !URL.canParse(origin) || new URL(origin).origin !== origin ||
  ![binding, company, agent].every(value => uuid.test(value)) ||
  !/^[1-9][0-9]*$/.test(generation) || !Number.isSafeInteger(Number(generation))
) {
  console.error("Usage: node scripts/muse-fresh-install.mjs <https-origin> <binding-uuid> <generation> <company-uuid> <agent-uuid>");
  process.exit(2);
}

const digest = value => createHash("sha256").update(value).digest("hex");
const assets = {};
for (const name of ["client.py", "detector.sh", "instructions.md"]) {
  const file = new URL(`../server/src/services/scripts/v11/${name}`, import.meta.url);
  assets[name] = { sha256: digest(readFileSync(file)) };
}
const manifest = digest(JSON.stringify({ version: 1, assetVersion: 11, clientVersion: "11", assets }));
if (manifest !== "55105b19a687eea52190a6bcb34feb32c1f859afb3f04ef667d873c37b7e1202") {
  throw new Error("Local Muse files do not match the v11 release. Stop setup.");
}
const wrapper = `#!/usr/bin/env bash\nexec bash "$HOME/.config/paperclip-muse/v11/detector.sh" "${binding}"\n`;
const client = `python3 client.py --binding ${binding}`;
const hook = `~/hooks/scripts/paperclip-muse-${binding}.sh`;

console.log(`Fresh v11 qualification only. After Secure Vault consent, verify that the preceding invitation specifies ${origin}, company ${company}, agent ${agent} and binding ${binding}. Stop on any mismatch, refusal, missing approval or competing installation instructions. Never copy credentials or store the ticket.

Check for existing state for this binding under ~/.config/paperclip-muse/ including version directories, the paired skill, ${hook} and numbered copies. Check hooks.list({include_disabled: true}). Stop if any match this binding. Preserve all other hooks, files and journals. Never use this procedure to upgrade, repair or replace a connection.

Verify these SHA-256 digests at ${origin}/api/muse/v1/assets/11/ before installation. Do not overwrite different files or follow redirects. Stop if any check fails.
manifest.json ${manifest}
${Object.entries(assets).map(([name, pin]) => name + " " + pin.sha256).join("\n")}

Install the three verified files privately in ~/.config/paperclip-muse/v11/. Require owner-matched regular files, one hard link and no symlinks. Use the supplied client unchanged in that directory. Follow only steps 3–5 of "Install once" in instructions.md. Run ${client} configure --origin ${origin} with the four delegation arguments from step 3. Pass each original label as a single literal argument without shell evaluation. Then run ${client} preflight. Public metadata grants no authority. Respect site approvals and the 120-second timeout. Never bypass provider checks.

Use the following steps for status and registration. Run ${client} status through the paired Secure Vault connection. On any authorization failure stop and preserve state. Require the exact scope above, generation ${generation}, support for 11, task.update in idleOperations, local client 11, zero pending commands and state under ~/.config/paperclip-muse/v11/${binding}/. Verify the same scope and generation in ~/workspace/skills/paperclip-muse-${binding}/SKILL.md. Stop if uncertain.

Verify ${hook} is your private regular file, mode 0700, one hard link, no symlinks, SHA-256 ${digest(wrapper)}. List hooks again including disabled entries. Only if none match, register once with hooks.add using the expanded script_path, no arguments and five-second checks. If only inline registration is supported, use the verified two-line wrapper verbatim with its trailing newline. Never inline the detector.

Even after a lost response, list hooks again including disabled entries. Require exactly one match across all entries. It must be enabled every five seconds with no arguments. Verify the same owner, regular file, single link, no symlinks and wrapper hash at the actual registered path. Accept only the original path or a numbered managed copy in the same directory. Preserve managed permissions. Record the hook ID and exact path for cleanup. Stop on uncertainty without adding another hook.

End this turn. Only a separate detector wake can confirm the authenticated readiness challenge. Never confirm it during setup. On subsequent wakes use pickup --brief and the paired skill. Handle Stop first. A signal or an offer never authorizes task effects.`);
