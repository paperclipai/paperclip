import { useLayoutEffect, useMemo, useRef, useState } from "react";
import type { WikiPageSummary } from "@paperclipai/shared";
import { MarkdownBody } from "../components/MarkdownBody";
import { Link } from "../lib/router";
import { cn } from "../lib/utils";

export const wikiSections = [["company", "Pages"], ["agent_notes", "Agent notes"]] as const;
export const wikiHref = (slug: string) => `/wiki/${encodeURIComponent(slug)}`;

export function WikiTree({ pages, currentId }: { pages: WikiPageSummary[]; currentId?: string }) {
  const children = useMemo(() => {
    const groups = new Map<string, WikiPageSummary[]>();
    for (const page of pages) {
      const key = page.parentPageId ?? page.section;
      const siblings = groups.get(key) ?? [];
      siblings.push(page);
      groups.set(key, siblings);
    }
    return groups;
  }, [pages]);

  function renderBranch(key: string) {
    const siblings = children.get(key);
    if (!siblings) return null;
    return (
      <ul className="space-y-0.5">
        {siblings.map((page) => (
          <li key={page.id}>
            <Link
              to={wikiHref(page.slug)}
              aria-current={currentId === page.id ? "page" : undefined}
              className={cn("block truncate rounded-md px-2 py-1 text-sm hover:bg-accent",
                currentId === page.id && "bg-accent font-medium text-accent-foreground")}
            >
              {page.title ?? page.slug}
            </Link>
            {children.has(page.id) && <div className="ml-3 border-l border-border pl-2">{renderBranch(page.id)}</div>}
          </li>
        ))}
      </ul>
    );
  }

  return (
    <nav aria-label="Wiki pages" className="space-y-4">
      {wikiSections.map(([section, label]) => (
        <section key={section} aria-label={label}>
          <h2 className="px-2 pb-1 text-xs font-medium text-muted-foreground">{label}</h2>
          {renderBranch(section) ?? <p className="px-2 text-sm text-muted-foreground">No pages yet</p>}
        </section>
      ))}
    </nav>
  );
}

export function WikiBody({ body }: { body: string }) {
  const content = useRef<HTMLDivElement>(null);
  const [headings, setHeadings] = useState<Array<{ id: string; label: string; level: number }>>([]);

  useLayoutEffect(() => {
    // Use rendered headings so the outline follows the same Markdown grammar as the body.
    const nodes = content.current?.querySelectorAll<HTMLElement>("h1, h2, h3, h4, h5, h6") ?? [];
    setHeadings(Array.from(nodes, (node, index) => {
      const id = `wiki-heading-${index + 1}`;
      node.id = id;
      node.tabIndex = -1;
      return { id, label: node.textContent?.trim() ?? "", level: Number(node.tagName.slice(1)) };
    }).filter((heading) => heading.label));
  }, [body]);

  const topLevel = Math.min(...headings.map((heading) => heading.level));
  return (
    <div className="flex min-w-0 flex-col-reverse items-start gap-5 lg:flex-row lg:gap-8">
      <div ref={content} className="min-w-0 flex-1">
        <MarkdownBody>{body}</MarkdownBody>
      </div>
      {headings.length > 0 && (
        <nav aria-label="On this page" className="w-full shrink-0 lg:sticky lg:top-0 lg:w-48">
          <h2 className="mb-2 text-xs font-medium text-muted-foreground">On this page</h2>
          <ul className="space-y-1 border-l border-border pl-3 text-sm">
            {headings.map(({ id, label, level }) => (
              <li key={id} className={level > topLevel ? "pl-3" : undefined}>
                <a href={`#${id}`} className="break-words text-muted-foreground hover:text-foreground">{label}</a>
              </li>
            ))}
          </ul>
        </nav>
      )}
    </div>
  );
}
