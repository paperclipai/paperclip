import { useMemo } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { X } from "lucide-react";
import type { CompanySkillDetail, CompanySkillListItem } from "@paperclipai/shared";
import { companySkillsApi } from "@/api/companySkills";
import { MarkdownBody } from "@/components/MarkdownBody";
import { Button } from "@/components/ui/button";
import { skillRoute, skillStudioRoute, type CompanySkillRouteSubject } from "@/lib/company-skill-routes";
import { queryKeys } from "@/lib/queryKeys";
import { skillFileLinkHref } from "@/lib/skill-file-links";
import { Link, useSearchParams } from "@/lib/router";
import { useCompany } from "@/context/CompanyContext";

interface GridSkill {
  key: string;
  skillId: string | null;
  name: string;
  description: string | null;
  tagline: string | null;
  sourceLabel?: string | null;
  sourceBadge?: string | null;
}

function skillFileQuery(companyId: string, skillId: string) {
  return {
    queryKey: queryKeys.companySkills.file(companyId, skillId, "SKILL.md"),
    queryFn: () => companySkillsApi.file(companyId, skillId, "SKILL.md"),
    staleTime: 30_000,
  };
}

export function CompactSkillGrid<T extends GridSkill>({ cards, onOpen }: {
  cards: T[];
  onOpen: (card: T) => void;
}) {
  const { selectedCompanyId } = useCompany();
  const queryClient = useQueryClient();
  const groups = useMemo(() => {
    const grouped = new Map<string, T[]>();
    for (const card of cards) {
      const source = card.sourceLabel || (card.sourceBadge === "bundled" ? "Bundled" : "Company");
      const items = grouped.get(source) ?? [];
      items.push(card);
      grouped.set(source, items);
    }
    return grouped;
  }, [cards]);

  return (
    <div className="flex flex-col gap-5">
      {[...groups].map(([source, items]) => (
        <section key={source} className="flex flex-col gap-2">
          <h2 className="text-sm font-medium text-muted-foreground">{source}</h2>
          <div className="grid gap-2 sm:grid-cols-2 xl:grid-cols-3">
            {items.map((card) => {
              const prefetch = () => {
                if (selectedCompanyId && card.skillId) {
                  void queryClient.prefetchQuery(skillFileQuery(selectedCompanyId, card.skillId));
                }
              };
              return (
                <button
                  key={card.key}
                  type="button"
                  className="flex min-w-0 flex-col items-start gap-1 rounded-lg border border-border px-3 py-2 text-left hover:bg-accent/50 focus-visible:outline-ring"
                  onPointerEnter={prefetch}
                  onFocus={prefetch}
                  onClick={() => onOpen(card)}
                >
                  <span className="w-full truncate font-mono text-sm font-medium">{card.name}</span>
                  {card.description || card.tagline ? (
                    <span className="line-clamp-2 text-xs text-muted-foreground">{card.description || card.tagline}</span>
                  ) : null}
                </button>
              );
            })}
          </div>
        </section>
      ))}
    </div>
  );
}

export function SkillPreviewPanel({
  companyId, skill, routeSkills, onRemove,
}: {
  companyId: string;
  skill: CompanySkillListItem;
  routeSkills: CompanySkillRouteSubject[];
  onRemove: (detail: CompanySkillDetail) => void;
}) {
  const [, setParams] = useSearchParams();
  const file = useQuery(skillFileQuery(companyId, skill.id));
  const detail = useQuery({
    queryKey: queryKeys.companySkills.detail(companyId, skill.id),
    queryFn: () => companySkillsApi.detail(companyId, skill.id),
  });
  function close() {
    setParams((current) => {
      const next = new URLSearchParams(current);
      next.delete("skill");
      return next;
    });
  }

  return (
    <aside aria-label={`${skill.name} preview`} className="fixed inset-y-0 right-0 z-40 flex w-full flex-col border-l border-border bg-background shadow-lg sm:max-w-lg">
      <header className="flex items-start gap-2 border-b border-border p-4">
        <div className="min-w-0 flex-1">
          <h2 className="break-words font-mono text-sm font-semibold">{skill.name}</h2>
          {skill.sourceLabel ? <p className="text-xs text-muted-foreground">{skill.sourceLabel}</p> : null}
        </div>
        <Button asChild size="sm" variant="ghost"><Link to={skillRoute(skill, routeSkills)}>Open skill</Link></Button>
        {skill.editable ? <Button asChild size="sm" variant="outline"><Link to={skillStudioRoute(skill.id)}>Edit</Link></Button> : null}
        {detail.data?.editable ? (
          <Button size="sm" variant="ghost" onClick={() => onRemove(detail.data!)}>Remove</Button>
        ) : null}
        <Button size="icon-sm" variant="ghost" aria-label="Close skill preview" onClick={close}><X className="size-4" /></Button>
      </header>
      <div className="min-h-0 flex-1 overflow-y-auto p-4">
        {file.data ? <MarkdownBody resolveLinkHref={(href) => skillFileLinkHref(detail.data ?? { ...skill, metadata: null }, "SKILL.md", href, routeSkills)}>{file.data.content.replace(/^---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/, "")}</MarkdownBody>
          : file.isError ? <p role="alert" className="text-sm text-destructive">Could not load SKILL.md.</p>
          : <p role="status" className="text-sm text-muted-foreground">Opening SKILL.md…</p>}
      </div>
    </aside>
  );
}
