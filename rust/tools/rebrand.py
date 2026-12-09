#!/usr/bin/env python3
"""Exports source from the oracle worktree into the Clippy product repo, renamed (ADR-028..032).

Usage:
  rebrand.py <oracle-repo> <product-repo> <path>...   e.g. rebrand.py . ~/leeroy/clippy ui packages/shared

- Copies the git-tracked files under each <path> (never build output or untracked files).
- Renames file contents and path components with RULES, in order.
- Drops the original's own license files (its notice ships in LICENSES/) and brand artwork
  (ARTWORK); every other license file is copied unchanged; copies the files in
  rust/tools/rebrand-overrides/ (product-relative paths) over the result.
- Fails, listing every hit, if the original's name survives anywhere outside LICENSES/.

Running it again overwrites the exported files, so upstream changes come in the same way.
"""
import os

import pathspec
import re
import shutil
import subprocess
import sys

# Order matters: domains before the bare name, so `paperclip.ing` never becomes the real
# domain `clippy.ing` owned by someone else. `.example` and `.test` are reserved (RFC 2606).
RULES = [
    # The root workspace is "paperclip" and the CLI "paperclipai": both would become "clippy".
    (re.compile(r'^(  "name": )"paperclip",$', re.M), lambda m: m.group(1) + '"clippy-workspace",'),
    (re.compile(r"github\.com/paperclipai/paperclip(\.git)?"), lambda m: "github.com/einyx/clippy" + (m.group(1) or "")),
    # Domains, also written as regex source with escaped dots (`paperclip\.dev`): both forms must
    # map to the same name, or a pattern stops matching the host it was written for.
    *[
        (re.compile(r"\b((?:[a-z0-9-]+\\?\.)*)paperclip(\\?)\." + tld + r"\b"),
         lambda m, to=to: m.group(1) + to.replace(".", m.group(2) + "."))
        for tld, to in (("ing", "clippy.example"), ("app", "app.clippy.example"), ("dev", "dev.clippy.example"))
    ],
    (re.compile(r"discord\.gg/paperclipai\b"), lambda m: "clippy.example/community"),
    (re.compile(r"x\.com/papercliping\b"), lambda m: "clippy.example/news"),
    (re.compile(r"@paperclipai/"), lambda m: "@clippy/"),
    (re.compile(r"Paperclip AI\b"), lambda m: "Clippy"),
    (re.compile(r"paperclipai"), lambda m: "clippy"),
    (re.compile(r"PAPERCLIP"), lambda m: "CLIPPY"),
    (re.compile(r"Paper[Cc]lip"), lambda m: "Clippy"),
    (re.compile(r"paper[Cc]lip"), lambda m: "clippy"),
    (re.compile(r"papercliping"), lambda m: "clippy"),
    # Key, token and invite prefixes (pcp_, pcp_board_, pcp_invite_, pcp_pair_, ...), wherever
    # they start a word: inside strings, URLs and docs alike (ADR-028).
    (re.compile(r"(?<![A-Za-z0-9])pcp_"), lambda m: "clp_"),
    # Any other casing (tests of case-insensitive matching use e.g. ".PaPeRcLiP"): keep it
    # mixed-case, so such a test still checks what it checked.
    (re.compile(r"paperclip", re.I), lambda m: "ClIpPy"),
]
LEFTOVER = re.compile(rb"paper\s*clip|papercliping|\bpcp_", re.I)

# Product-relative paths (after renaming) removed from the export; ADR-032 placeholders in
# rebrand-overrides/ take their place where the app needs a file.
ARTWORK = re.compile(
    r"^ui/public/(favicon.*|android-chrome-.*|apple-touch-icon.*|worktree-favicon.*|"
    r"clippy-thinking\.svg|announcement-preview\.svg)$"
)
ORIGINAL_COPYRIGHT = re.compile(rb"Copyright \(c\) \d{4} Paperclip AI")
LICENSE_FILE = re.compile(r"(^|/)(LICEN[CS]E(\.[a-z]+)?|COPYING)$", re.I)


# lucide-react's attachment icon is named Paperclip. ADR-032 rules out paperclip imagery, so
# files that import it get lucide's FilePlus instead, as AttachmentIcon; it is used only as a JSX
# tag or as the value of an icon key or prop. Other "Paperclip" words in those files are product text and are
# renamed by RULES as usual.
LUCIDE_IMPORT = re.compile(r'(import\s*\{)([^}]*)(\}\s*from\s*"lucide-react")', re.S)
# JSX tags, and any `icon`/`Icon`-named key or prop: `icon: X`, `Icon: X`, `assignIcon={X}`.
ICON_USE = re.compile(r"(<|</|\b\w*[Ii]con\s*(?::|=\s*\{)\s*)Paperclip\b")


def swap_attachment_icon(text):
    def fix_import(m):
        names = re.sub(r"\bPaperclip\b", "FilePlus as AttachmentIcon", m.group(2))
        return m.group(1) + names + m.group(3)

    if not any(re.search(r"\bPaperclip\b", m.group(2)) for m in LUCIDE_IMPORT.finditer(text)):
        return text
    text = LUCIDE_IMPORT.sub(fix_import, text)
    return ICON_USE.sub(lambda m: m.group(1) + "AttachmentIcon", text)


ADAPTATION_NOTE = re.compile(rb"\n\nPaperclip adaptations:.*\Z", re.S)


def write_third_party(oracle, product, notes):
    """ADR-029: the one file of the product that names the original."""
    with open(os.path.join(oracle, "LICENSE"), encoding="utf-8") as fh:
        original = fh.read().strip()
    out = [
        "# Third-party notices",
        "",
        "Clippy is derived from Paperclip (https://github.com/paperclipai/paperclip), used under the",
        "MIT License:",
        "",
        "```",
        original,
        "```",
    ]
    if notes:
        out += ["", "## Changes made by Paperclip to third-party files", ""]
        for rel, note in sorted(set(notes)):
            out += [f"- `{rel}`: {note}"]
    path = os.path.join(product, "LICENSES", "THIRD-PARTY.md")
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, "w", encoding="utf-8") as fh:
        fh.write("\n".join(out) + "\n")


def rename(text):
    text = swap_attachment_icon(text)
    for pattern, repl in RULES:
        text = pattern.sub(repl, text)
    return text


def is_binary(data):
    return b"\0" in data[:8192]


def main():
    if len(sys.argv) < 4:
        sys.exit(__doc__)
    oracle = os.path.abspath(sys.argv[1])
    product = os.path.abspath(os.path.expanduser(sys.argv[2]))
    paths = sys.argv[3:]
    overrides = os.path.join(oracle, "rust", "tools", "rebrand-overrides")
    files = subprocess.run(
        ["git", "-C", oracle, "ls-files", "-z", "--", *paths],
        check=True, capture_output=True,
    ).stdout.decode().split("\0")
    written = dropped = 0
    notes = []
    for rel in filter(None, files):
        src = os.path.join(oracle, rel)
        if not os.path.isfile(src) or os.path.islink(src):
            continue
        out_rel = rename(rel)
        if ARTWORK.match(out_rel):
            dropped += 1
            continue
        with open(src, "rb") as fh:
            data = fh.read()
        is_license = bool(LICENSE_FILE.search(out_rel))
        if is_license and ORIGINAL_COPYRIGHT.search(data):
            # The original's own notice ships once, in LICENSES/THIRD-PARTY.md (ADR-029).
            dropped += 1
            continue
        # Anyone else's license ships byte for byte: a license text is never renamed. A note the
        # original appended about its own changes moves to LICENSES/THIRD-PARTY.md.
        if is_license:
            note = ADAPTATION_NOTE.search(data)
            if note:
                notes.append((out_rel, note.group(0).decode("utf-8").strip()))
                data = data[: note.start()].rstrip(b"\n") + b"\n"
        if not is_license and not is_binary(data):
            try:
                data = rename(data.decode("utf-8")).encode("utf-8")
            except UnicodeDecodeError:
                pass
        dst = os.path.join(product, out_rel)
        os.makedirs(os.path.dirname(dst), exist_ok=True)
        with open(dst, "wb") as fh:
            fh.write(data)
        shutil.copymode(src, dst)
        written += 1
    for root, _, names in os.walk(overrides):
        for name in names:
            src = os.path.join(root, name)
            dst = os.path.join(product, os.path.relpath(src, overrides))
            os.makedirs(os.path.dirname(dst), exist_ok=True)
            shutil.copy2(src, dst)
            written += 1
    write_third_party(oracle, product, notes)
    written += 1
    # What the product's .gitignore leaves out (install downloads, build output) is never
    # published, so it is not scanned; everything else is, including files left by older exports.
    ignored = pathspec.GitIgnoreSpec.from_lines([])
    gitignore = os.path.join(product, ".gitignore")
    if os.path.exists(gitignore):
        with open(gitignore, encoding="utf-8") as fh:
            ignored = pathspec.GitIgnoreSpec.from_lines(fh)
    hits = []
    for root, dirs, names in os.walk(product):
        dirs[:] = [
            d for d in dirs
            if d not in (".git", "node_modules", "target", "dist", "LICENSES")
            and not ignored.match_file(os.path.relpath(os.path.join(root, d), product) + "/")
        ]
        for name in names:
            p = os.path.join(root, name)
            rel = os.path.relpath(p, product)
            if ignored.match_file(rel):
                continue
            if LEFTOVER.search(rel.encode()):
                hits.append(f"{rel}: path")
                continue
            with open(p, "rb") as fh:
                for n, line in enumerate(fh, 1):
                    if LEFTOVER.search(line):
                        hits.append(f"{rel}:{n}: {line.strip()[:120].decode('utf-8', 'replace')}")
    print(f"written={written} dropped={dropped} leftover_references={len(hits)}")
    if hits:
        print("\n".join(hits[:50]))
        if len(hits) > 50:
            print(f"... and {len(hits) - 50} more")
        sys.exit(1)


if __name__ == "__main__":
    main()
