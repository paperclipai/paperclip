import type { CommandManagedRuntimeRunner } from "@paperclipai/adapter-utils/command-managed-runtime";
import { parseRemoteExecutableCandidate } from "./codex-model-fallback.js";

const DIGEST_HEX_PATTERN = /^[0-9a-f]{64}$/;
export const SSH_RUNNERD_CACHE_MAX_ENTRIES = 3;
export const SSH_PROVIDER_PACK_CACHE_MAX_ENTRIES = 4;
export const SSH_CACHE_PRUNE_MIN_AGE_MS = 24 * 60 * 60 * 1000;

export function normalizeSha256Hex(digest: string): string | null {
  const hex = digest.startsWith("sha256:") ? digest.slice("sha256:".length) : digest;
  return DIGEST_HEX_PATTERN.test(hex) ? hex : null;
}

export const SSH_RUNNERD_CACHE_LOOKUP_SCRIPT = [
  "set -eu",
  "digest=$1",
  'case "$digest" in *[!0-9a-f]*) exit 1 ;; esac',
  'test "${#digest}" -eq 64 || exit 1',
  'case "${HOME:-}" in /*) ;; *) exit 1 ;; esac',
  'p1="$HOME/.local/share/paperclip-runner"',
  'p2="$p1/cache"',
  'p3="$p2/runnerd"',
  'entry="$p3/$digest"',
  'candidate="$entry/paperclip-runnerd"',
  'for p in "$p1" "$p2" "$p3" "$entry" "$candidate"; do test ! -L "$p" || exit 1; done',
  'test -f "$candidate" && test -x "$candidate" || exit 1',
  'if command -v sha256sum >/dev/null 2>&1; then actual=$(sha256sum "$candidate" | awk \'{print $1}\'); else actual=$(shasum -a 256 "$candidate" | awk \'{print $1}\'); fi',
  'test "$actual" = "$digest" || exit 1',
  'touch "$entry" 2>/dev/null || true',
  'printf "%s\\n" "$candidate"',
].join("; ");

export const SSH_RUNNERD_CACHE_INSTALL_SCRIPT = [
  "set -eu",
  "src=$1; dst=$2",
  'case "$src" in /*) ;; *) exit 1 ;; esac',
  'case "$dst" in /*) ;; *) exit 1 ;; esac',
  'test ! -L "$src" && test -f "$src" && test -x "$src" || exit 1',
  'test ! -d "$dst" || exit 1',
  "umask 077",
  'mkdir -p "$(dirname "$dst")"',
  'tmp="${dst}.tmp.$$"',
  'trap \'rm -f "$tmp"\' EXIT HUP INT TERM',
  'ln "$src" "$tmp" 2>/dev/null || cp "$src" "$tmp"',
  'chmod 700 "$tmp"',
  'mv -f "$tmp" "$dst"',
  "trap - EXIT HUP INT TERM",
].join("; ");

const SSH_RUNNERD_CACHE_POPULATE_NODE_SCRIPT = [
  'const fs=require("node:fs"),path=require("node:path"),crypto=require("node:crypto");',
  'const [src,digest,maxKeepRaw,minAgeRaw]=process.argv.slice(1);',
  'const home=process.env.HOME||"";',
  'if(!home.startsWith("/")||!/^[0-9a-f]{64}$/.test(digest))process.exit(1);',
  'const ensureDir=(dir)=>{try{const st=fs.lstatSync(dir);if(st.isSymbolicLink()||!st.isDirectory())process.exit(1);}catch(e){if(e.code!=="ENOENT")process.exit(1);fs.mkdirSync(dir,{mode:0o700});}};',
  'const shareDir=path.posix.join(home,".local","share");',
  'fs.mkdirSync(shareDir,{recursive:true,mode:0o700});',
  'const p1=path.posix.join(shareDir,"paperclip-runner");',
  'const p2=path.posix.join(p1,"cache");',
  'const p3=path.posix.join(p2,"runnerd");',
  'const entry=path.posix.join(p3,digest);',
  'for(const d of [p1,p2,p3,entry])ensureDir(d);',
  'const srcStat=fs.lstatSync(src);',
  'if(srcStat.isSymbolicLink()||!srcStat.isFile())process.exit(1);',
  'const actual=crypto.createHash("sha256").update(fs.readFileSync(src)).digest("hex");',
  'if(actual!==digest)process.exit(1);',
  'const dest=path.posix.join(entry,"paperclip-runnerd");',
  'try{if(fs.lstatSync(dest).isSymbolicLink())process.exit(1);}catch(e){if(e.code!=="ENOENT")process.exit(1);}',
  'const tmp=path.posix.join(entry,".paperclip-runnerd.tmp."+process.pid);',
  'try{try{fs.linkSync(src,tmp);}catch{fs.copyFileSync(src,tmp);}fs.chmodSync(tmp,0o700);fs.renameSync(tmp,dest);}catch(e){try{fs.rmSync(tmp,{force:true});}catch{}process.exit(1);}',
  'const now=new Date();try{fs.utimesSync(entry,now,now);}catch{}',
  'const maxKeep=Number(maxKeepRaw),minAge=Number(minAgeRaw);',
  'const entries=fs.readdirSync(p3).filter(n=>/^[0-9a-f]{64}$/.test(n)).map(n=>{const full=path.posix.join(p3,n);try{const st=fs.lstatSync(full);return st.isDirectory()&&!st.isSymbolicLink()?{name:n,full,mtimeMs:st.mtimeMs}:null;}catch{return null;}}).filter(Boolean).sort((a,b)=>b.mtimeMs-a.mtimeMs);',
  'for(const item of entries.slice(maxKeep)){if(item.name===digest)continue;if(Date.now()-item.mtimeMs<minAge)continue;try{fs.rmSync(item.full,{recursive:true,force:true});}catch{}}',
].join("");

export const SSH_PROVIDER_PACK_CACHE_DISCOVER_SCRIPT = [
  "digest=${1:-}",
  'case "${HOME:-}" in /*) case "$digest" in ""|*[!0-9a-f]*) ;; *) if test "${#digest}" -eq 64; then p1="$HOME/.local/share/paperclip-runner"; p2="$p1/cache"; p3="$p2/provider-pack"; entry="$p3/$digest"; if test ! -L "$p1" && test ! -L "$p2" && test ! -L "$p3" && test ! -L "$entry" && test -d "$entry" && test -f "$entry/provider-pack.json"; then touch "$entry" 2>/dev/null || true; printf \'%s\\n\' "$entry"; fi; fi ;; esac ;; esac',
  'for candidate in /opt/paperclip-runner/provider-pack "$HOME/.local/share/paperclip-runner/provider-pack"; do if [ -f "$candidate/provider-pack.json" ]; then printf \'%s\\n\' "$candidate"; fi; done',
].join("; ");

const SSH_PROVIDER_PACK_CACHE_FINALIZE_NODE_SCRIPT = [
  'const fs=require("node:fs"),path=require("node:path");',
  'const [cacheRoot,tmpDir,digest,maxKeepRaw,minAgeRaw,replaceRaw]=process.argv.slice(1);',
  'if(!/^[0-9a-f]{64}$/.test(digest))process.exit(1);',
  'const dest=path.posix.join(cacheRoot,digest);',
  'const replace=replaceRaw==="1";',
  'let stale=null;',
  'if(replace){try{const st=fs.lstatSync(dest);if(st.isSymbolicLink())process.exit(1);stale=path.posix.join(cacheRoot,".stale."+digest+"."+process.pid);fs.renameSync(dest,stale);}catch(e){if(e.code!=="ENOENT")process.exit(1);}}',
  'try{fs.renameSync(tmpDir,dest);}catch(e){try{fs.rmSync(tmpDir,{recursive:true,force:true});}catch{}if(stale){try{fs.renameSync(stale,dest);}catch{}}if(e.code!=="EEXIST"&&e.code!=="ENOTEMPTY")process.exit(1);}',
  'if(stale){try{fs.rmSync(stale,{recursive:true,force:true});}catch{}}',
  'const now=new Date();try{fs.utimesSync(dest,now,now);}catch{}',
  'const maxKeep=Number(maxKeepRaw),minAge=Number(minAgeRaw);',
  'const entries=fs.readdirSync(cacheRoot).filter(n=>/^[0-9a-f]{64}$/.test(n)).map(n=>{const full=path.posix.join(cacheRoot,n);try{const st=fs.lstatSync(full);return st.isDirectory()&&!st.isSymbolicLink()?{name:n,full,mtimeMs:st.mtimeMs}:null;}catch{return null;}}).filter(Boolean).sort((a,b)=>b.mtimeMs-a.mtimeMs);',
  'for(const item of entries.slice(maxKeep)){if(item.name===digest)continue;if(Date.now()-item.mtimeMs<minAge)continue;try{fs.rmSync(item.full,{recursive:true,force:true});}catch{}}',
].join("");

export const SSH_PROVIDER_PACK_CACHE_INSTALL_SCRIPT = [
  "set -eu",
  "src=$1; dst=$2",
  'case "$src" in /*) ;; *) exit 1 ;; esac',
  'case "$dst" in /*) ;; *) exit 1 ;; esac',
  'test ! -L "$src" && test -d "$src" && test -f "$src/provider-pack.json" || exit 1',
  "umask 077",
  'mkdir -p "$(dirname "$dst")"',
  'tmp="${dst}.tmp.$$"',
  'trap \'rm -rf "$tmp"\' EXIT HUP INT TERM',
  'cp -cRp "$src" "$tmp" 2>/dev/null || { rm -rf "$tmp"; cp -Rp "$src" "$tmp"; }',
  'chmod 700 "$tmp"',
  'rm -rf "$dst"',
  'mv "$tmp" "$dst"',
  "trap - EXIT HUP INT TERM",
].join("; ");

export const SSH_PROVIDER_PACK_CACHE_POPULATE_SCRIPT = [
  "set -eu",
  "src=$1; digest=$2; max_keep=$3; min_age=$4; replace=${5:-0}",
  'case "$src" in /*) ;; *) exit 1 ;; esac',
  'case "$digest" in *[!0-9a-f]*) exit 1 ;; esac',
  'test "${#digest}" -eq 64 || exit 1',
  'case "${HOME:-}" in /*) ;; *) exit 1 ;; esac',
  'test ! -L "$src" && test -d "$src" && test -f "$src/provider-pack.json" || exit 1',
  "umask 077",
  'mkdir -p "$HOME/.local/share"',
  'p1="$HOME/.local/share/paperclip-runner"; p2="$p1/cache"; p3="$p2/provider-pack"',
  'for d in "$p1" "$p2" "$p3"; do test ! -L "$d" || exit 1; if test -e "$d"; then test -d "$d" || exit 1; else mkdir -m 0700 "$d"; fi; done',
  'dest="$p3/$digest"',
  'test ! -L "$dest" || exit 1',
  'if test "$replace" != "1" && test -d "$dest" && test -f "$dest/provider-pack.json"; then touch "$dest" 2>/dev/null || true; exit 0; fi',
  'tmp="$p3/.tmp.$digest.$$"',
  'trap \'rm -rf "$tmp"\' EXIT HUP INT TERM',
  'cp -cRp "$src" "$tmp" 2>/dev/null || { rm -rf "$tmp"; cp -Rp "$src" "$tmp"; }',
  'chmod 700 "$tmp"',
  `node -e '${SSH_PROVIDER_PACK_CACHE_FINALIZE_NODE_SCRIPT}' "$p3" "$tmp" "$digest" "$max_keep" "$min_age" "$replace"`,
  "trap - EXIT HUP INT TERM",
].join("; ");

export function isSshCachedProviderPackPath(candidatePath: string, digest: string): boolean {
  const digestHex = normalizeSha256Hex(digest);
  if (!digestHex) return false;
  return candidatePath.endsWith(`/.local/share/paperclip-runner/cache/provider-pack/${digestHex}`);
}

export async function discoverCachedSshRunner(input: {
  runner: CommandManagedRuntimeRunner;
  cwd: string;
  digest: string;
}): Promise<string | null> {
  const digestHex = normalizeSha256Hex(input.digest);
  if (!digestHex) return null;
  try {
    const result = await input.runner.execute({
      command: "sh",
      args: ["-c", SSH_RUNNERD_CACHE_LOOKUP_SCRIPT, "paperclip-ssh-runnerd-cache-lookup", digestHex],
      cwd: input.cwd,
      bypassSession: true,
      timeoutMs: 10_000,
    });
    if (result.exitCode !== 0 || result.timedOut) return null;
    return parseRemoteExecutableCandidate(result.stdout);
  } catch {
    return null;
  }
}

export async function installCachedSshRunner(input: {
  runner: CommandManagedRuntimeRunner;
  cwd: string;
  cachedPath: string;
  targetPath: string;
}): Promise<void> {
  const result = await input.runner.execute({
    command: "sh",
    args: ["-c", SSH_RUNNERD_CACHE_INSTALL_SCRIPT, "paperclip-ssh-runnerd-cache-install", input.cachedPath, input.targetPath],
    cwd: input.cwd,
    bypassSession: true,
    timeoutMs: 10_000,
  });
  if (result.exitCode !== 0 || result.timedOut) {
    throw new Error("runner_remote_cached_install_failed");
  }
}

export async function populateCachedSshRunner(input: {
  runner: CommandManagedRuntimeRunner;
  cwd: string;
  sourceBinary: string;
  digest: string;
  maxEntries?: number;
  minAgeMs?: number;
}): Promise<void> {
  const digestHex = normalizeSha256Hex(input.digest);
  if (!digestHex) return;
  try {
    await input.runner.execute({
      command: "node",
      args: [
        "-e",
        SSH_RUNNERD_CACHE_POPULATE_NODE_SCRIPT,
        input.sourceBinary,
        digestHex,
        String(input.maxEntries ?? SSH_RUNNERD_CACHE_MAX_ENTRIES),
        String(input.minAgeMs ?? SSH_CACHE_PRUNE_MIN_AGE_MS),
      ],
      cwd: input.cwd,
      bypassSession: true,
      timeoutMs: 15_000,
    });
  } catch {
    return;
  }
}

export async function installCachedSshProviderPack(input: {
  runner: CommandManagedRuntimeRunner;
  cwd: string;
  cachedPackDir: string;
  targetPath: string;
}): Promise<boolean> {
  const result = await input.runner.execute({
    command: "sh",
    args: [
      "-c",
      SSH_PROVIDER_PACK_CACHE_INSTALL_SCRIPT,
      "paperclip-ssh-provider-pack-cache-install",
      input.cachedPackDir,
      input.targetPath,
    ],
    cwd: input.cwd,
    bypassSession: true,
    timeoutMs: 30_000,
  });
  return result.exitCode === 0 && !result.timedOut;
}

export async function populateCachedSshProviderPack(input: {
  runner: CommandManagedRuntimeRunner;
  cwd: string;
  sourcePackDir: string;
  digest: string;
  replaceExisting?: boolean;
  maxEntries?: number;
  minAgeMs?: number;
}): Promise<void> {
  const digestHex = normalizeSha256Hex(input.digest);
  if (!digestHex) return;
  try {
    await input.runner.execute({
      command: "sh",
      args: [
        "-c",
        SSH_PROVIDER_PACK_CACHE_POPULATE_SCRIPT,
        "paperclip-ssh-provider-pack-cache-populate",
        input.sourcePackDir,
        digestHex,
        String(input.maxEntries ?? SSH_PROVIDER_PACK_CACHE_MAX_ENTRIES),
        String(input.minAgeMs ?? SSH_CACHE_PRUNE_MIN_AGE_MS),
        input.replaceExisting ? "1" : "0",
      ],
      cwd: input.cwd,
      bypassSession: true,
      timeoutMs: 30_000,
    });
  } catch {
    return;
  }
}
