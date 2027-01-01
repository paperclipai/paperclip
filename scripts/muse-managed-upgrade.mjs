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
  console.error("Usage: node scripts/muse-managed-upgrade.mjs <https-origin> <binding-uuid> <generation> <company-uuid> <agent-uuid>");
  process.exit(2);
}

const digest = value => createHash("sha256").update(value).digest("hex");
const pins = ["client.py", "detector.sh", "instructions.md"].map(name => {
  const asset = new URL(`../server/src/services/scripts/v11/${name}`, import.meta.url);
  return `${name} ${digest(readFileSync(asset))}`;
});
const wrapper = version => `#!/usr/bin/env bash\nexec bash "$HOME/.config/paperclip-muse/v${version}/detector.sh" "${binding}"${version === 11 ? " v10" : ""}\n`;
const oldHash = digest(wrapper(10));
const script = wrapper(11);
const newHash = digest(script);
const source = `$HOME/hooks/scripts/paperclip-muse-${binding}.sh`;

console.log(`Upgrade only the idle personal Paperclip binding ${binding} generation ${generation} on ${origin} for company ${company} and agent ${agent}. Use the existing Vault grant. Preserve all journals and other hooks. Stop if there is work, an unresolved command, a permission prompt, a provider refusal or any mismatch. Never read secrets, change hook permissions, edit scripts by hand or add a hook.

This procedure is for Muse's inline script API only. The installed client owns the private source. Muse owns a separate registered copy. Keep both paths. For a direct file registration stop and use the file upgrade instead.

1. Use hooks.list({include_disabled: true}). Require exactly one matching hook, enabled every five seconds with no arguments. Record its ID and actual absolute path. Require an owner-matched regular single-link numbered copy of ${source} such as -2.sh, mode 0660, with no symlinks. Require the separate original at ${source} to be an owner-matched regular single-link file, mode 0700, with no symlinks. Verify SHA-256 for both. Allowed pairs (private, registered) are v10/v10, v10/v11 and v11/v11 only.
v10 ${oldHash}
v11 ${newHash}

2. Verify the three private files under ~/.config/paperclip-muse/v11/ against these SHA-256 values. Get missing files only from ${origin}/api/muse/v1/assets/11/ and use the supplied client unmodified.
${pins.join("\n")}

3. On every attempt verify the exact origin and IDs above against the paired skill and public receiver profile in the v10 state directory. Require no pending commands or outstanding work. While the private source is v10, run the verified v10 client's query with {"query":"identify"} through Vault. Require matching binding, generation, company and agent, setupComplete and support for client 11. Do not run v10 status or reconfigure. If the private source is already v11, resume only with the same saved upgrade record for this binding, generation and private path.

Recheck the private source and unique registration. Only for the v10/v10 pair, use hooks.update on that same ID with this exact script value including its final newline. Preserve schedule, enabled state, timeout and delivery. Skip the update if the registered copy already matches v11.
${JSON.stringify({script})}

4. Even after a lost response, list again including disabled hooks. Require the same single enabled hook ID, unchanged settings and a numbered copy under the same directory with the same file checks and the v11 digest. Keep its actual path for cleanup. Stop before activation on uncertainty. Do not send tasks, run pickup or check the public signal.

5. Publish the matching private source and skill through the verified v11 installer. Pass the following private source only after verifying the managed registration in step 4.
python3 "$HOME/.config/paperclip-muse/v11/client.py" --binding ${binding} upgrade --hook-script "${source}"

6. Verify scoped v11 status, the v10 state directory, and that detectorScriptPath is the private source. Re-list including disabled hooks. Confirm the ID, cadence, registered path and both v11 hashes. Report these observations separately. End the turn and wait for an independent Paperclip wake. If interrupted keep the binding idle and reconcile these same paths before resuming. Never downgrade or repeat an uncertain hook update.`);
