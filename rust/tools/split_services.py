#!/usr/bin/env python3
"""ADR-016: split server/src/services/ into strongly connected import groups.

Reads the relative imports of every non-test .ts file under the given directory,
builds the file import graph, finds strongly connected components (Tarjan, iterative),
and orders them so a group's imports come in earlier waves.

Usage: split_services.py <repo> <dir> [--json OUT]
"""
import json
import os
import re
import sys
from collections import defaultdict

IMPORT_RE = re.compile(
    r"""(?:^|\n)\s*(?:import|export)\s[^;]*?\sfrom\s+["']([^"']+)["']"""
    r"""|(?:^|\n)\s*import\s+["']([^"']+)["']"""
    r"""|\bimport\(\s*["']([^"']+)["']\s*\)""",
)
# `import type {..} from` / `export type {..} from`: no runtime edge; Rust puts the types in a
# shared module, so they do not order the port.
TYPE_IMPORT_RE = re.compile(r"""(?:^|\n)\s*(?:import|export)\s+type\s[^;]*?\sfrom\s+["'][^"']+["']""")
TYPES_ONLY = "--runtime-only" in sys.argv
TEST_RE = re.compile(r"(\.test\.|\.spec\.|__tests__/|\.test-support\.|\.harness\.|/fixtures?/)")


def resolve(src_file, spec, files):
    if not spec.startswith("."):
        return None
    base = os.path.normpath(os.path.join(os.path.dirname(src_file), spec))
    stem = re.sub(r"\.(js|mjs|cjs|ts)$", "", base)
    for cand in (stem + ".ts", stem + ".tsx", os.path.join(stem, "index.ts"), base):
        if cand in files:
            return cand
    return None


def tarjan(nodes, edges):
    index, low, on_stack, stack, comps = {}, {}, set(), [], []
    counter = 0
    for root in nodes:
        if root in index:
            continue
        work = [(root, iter(edges[root]))]
        index[root] = low[root] = counter
        counter += 1
        stack.append(root)
        on_stack.add(root)
        while work:
            node, it = work[-1]
            advanced = False
            for nxt in it:
                if nxt not in index:
                    index[nxt] = low[nxt] = counter
                    counter += 1
                    stack.append(nxt)
                    on_stack.add(nxt)
                    work.append((nxt, iter(edges[nxt])))
                    advanced = True
                    break
                if nxt in on_stack:
                    low[node] = min(low[node], index[nxt])
            if advanced:
                continue
            work.pop()
            if work:
                parent = work[-1][0]
                low[parent] = min(low[parent], low[node])
            if low[node] == index[node]:
                comp = []
                while True:
                    w = stack.pop()
                    on_stack.discard(w)
                    comp.append(w)
                    if w == node:
                        break
                comps.append(sorted(comp))
    return comps


def main():
    repo, target = sys.argv[1], sys.argv[2].rstrip("/")
    out = sys.argv[sys.argv.index("--json") + 1] if "--json" in sys.argv else None
    os.chdir(repo)
    files = set()
    for dirpath, _, names in os.walk(target):
        for n in names:
            p = os.path.join(dirpath, n)
            if n.endswith((".ts", ".tsx")) and not n.endswith(".d.ts") and not TEST_RE.search(p):
                files.add(p)
    edges, lines = defaultdict(set), {}
    for f in files:
        with open(f, encoding="utf-8", errors="replace") as fh:
            text = fh.read()
        lines[f] = text.count("\n") + 1
        if TYPES_ONLY:
            text = TYPE_IMPORT_RE.sub("\n", text)
        for m in IMPORT_RE.finditer(text):
            dep = resolve(f, next(g for g in m.groups() if g), files)
            if dep and dep != f:
                edges[f].add(dep)
    comps = tarjan(sorted(files), edges)
    comp_of = {f: i for i, c in enumerate(comps) for f in c}
    # Tarjan emits components in reverse topological order: dependencies first.
    wave = {}
    for i, c in enumerate(comps):
        deps = {comp_of[d] for f in c for d in edges[f]} - {i}
        wave[i] = 1 + max((wave[d] for d in deps), default=-1)
    groups = [
        {
            "id": i,
            "wave": wave[i],
            "files": c,
            "lines": sum(lines[f] for f in c),
            "imports": sorted({comp_of[d] for f in c for d in edges[f]} - {i}),
        }
        for i, c in enumerate(comps)
    ]
    if out:
        with open(out, "w") as fh:
            json.dump(groups, fh, indent=1)
    sizes = sorted((g["lines"] for g in groups), reverse=True)
    multi = [g for g in groups if len(g["files"]) > 1]
    print(f"files={len(files)} lines={sum(lines.values())} groups={len(groups)} "
          f"cyclic_groups={len(multi)} waves={max(wave.values()) + 1}")
    print("largest groups (lines, files):")
    for g in sorted(groups, key=lambda g: -g["lines"])[:12]:
        print(f"  {g['lines']:>7}  {len(g['files']):>4} files  wave {g['wave']:>3}  e.g. {g['files'][0]}")
    print(f"groups over 10k lines: {sum(s > 10000 for s in sizes)}; "
          f"under 500: {sum(s < 500 for s in sizes)}")


if __name__ == "__main__":
    main()
