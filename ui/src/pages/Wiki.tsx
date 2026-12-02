import { useEffect, useState, type FormEvent } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { MoreHorizontal, Plus } from "lucide-react";
import type { WikiPage, WikiPageSummary, WikiSection } from "@paperclipai/shared";
import { agentsApi } from "../api/agents";
import { wikiApi } from "../api/wiki";
import { MarkdownEditor } from "../components/MarkdownEditor";
import { PageSkeleton } from "../components/PageSkeleton";
import { QueryErrorState } from "../components/QueryView";
import { Button } from "../components/ui/button";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "../components/ui/dialog";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "../components/ui/dropdown-menu";
import { Input } from "../components/ui/input";
import { NativeSelect } from "../components/ui/select";
import { useBreadcrumbs } from "../context/BreadcrumbContext";
import { useCompany } from "../context/CompanyContext";
import { useNavigate, useParams } from "../lib/router";
import { wikiHref, wikiSections, WikiBody, WikiTree } from "./WikiContent";

type Action = "create" | "edit" | "move" | "keeper" | "archive";
const actionLabels: Record<Action, string> = {
  create: "New page", edit: "Edit page", move: "Move or reorder", keeper: "Change keeper", archive: "Archive page",
};
const noPages: WikiPageSummary[] = [];

function PageForm({ companyId, action, page, pages, close, saved }: {
  companyId: string; action: Action; page?: WikiPage; pages: WikiPageSummary[];
  close: () => void; saved: (page?: WikiPage) => void;
}) {
  const [title, setTitle] = useState(action === "edit" ? page?.title ?? "" : "");
  const [body, setBody] = useState(page?.body ?? "");
  const [baseRevisionId] = useState(page?.latestRevisionId);
  const [section, setSection] = useState<WikiSection>(page?.section ?? "company");
  const [parent, setParent] = useState(action === "create" ? "" : page?.parentPageId ?? "");
  const [keeper, setKeeper] = useState(action === "create" ? "" : page?.keeperAgentId ?? "");
  const [position, setPosition] = useState<number | null>(null);
  const showKeeper = action === "create" || action === "keeper";
  const agents = useQuery({ queryKey: ["wiki", companyId, "keepers"], queryFn: () => agentsApi.list(companyId), enabled: showKeeper });
  const mutation = useMutation({
    mutationFn: async () => {
      if (action === "create") return wikiApi.create(companyId, { title, section, parentPageId: parent || null, keeperAgentId: keeper || null });
      if (!page) throw new Error("Select a Wiki page");
      if (action === "edit") {
        if (!baseRevisionId) throw new Error("Reload the Wiki page before editing");
        return wikiApi.edit(companyId, page.id, { title, body, baseRevisionId });
      }
      if (action === "move") return wikiApi.move(companyId, page.id, { parentPageId: parent || null, sortOrder: position ?? defaultPosition });
      if (action === "keeper") return wikiApi.keeper(companyId, page.id, keeper || null);
      await wikiApi.archive(companyId, page.id);
    },
    onSuccess: (result) => saved(result ?? undefined),
  });

  const excluded = new Set<string>();
  if (action === "move" && page) {
    const children = new Map<string, string[]>();
    for (const item of pages) {
      if (!item.parentPageId) continue;
      const siblings = children.get(item.parentPageId) ?? [];
      siblings.push(item.id);
      children.set(item.parentPageId, siblings);
    }
    const visit = [page.id];
    while (visit.length) {
      const id = visit.pop()!;
      excluded.add(id);
      visit.push(...(children.get(id) ?? []));
    }
  }
  const siblings = pages.filter((item) => item.section === section && (item.parentPageId ?? "") === parent && item.id !== page?.id);
  const defaultPosition = page && parent === (page.parentPageId ?? "")
    ? siblings.filter((item) => item.sortOrder < page.sortOrder).length : siblings.length;

  function submit(event: FormEvent) {
    event.preventDefault();
    if (!mutation.isPending) mutation.mutate();
  }

  return (
    <Dialog open onOpenChange={(open) => { if (!open && !mutation.isPending) close(); }}>
      <DialogContent className={action === "edit" ? "sm:max-w-2xl" : undefined}>
        <DialogHeader><DialogTitle>{actionLabels[action]}</DialogTitle></DialogHeader>
        <form className="space-y-4" onSubmit={submit}>
          {(action === "create" || action === "edit") && (
            <label className="block space-y-1 text-sm">
              <span>Title</span>
              <Input required maxLength={200} value={title} onChange={(event) => setTitle(event.target.value)} />
            </label>
          )}
          {action === "edit" && (
            <MarkdownEditor ariaLabel="Page body" value={body} onChange={setBody} bordered
              className="max-h-72 overflow-auto" contentClassName="min-h-36" />
          )}
          {action === "create" && (
            <label className="block space-y-1 text-sm">
              <span>Section</span>
              <NativeSelect value={section} onChange={(event) => { setSection(event.target.value as WikiSection); setParent(""); }}>
                {wikiSections.map(([value, label]) => <option key={value} value={value}>{label}</option>)}
              </NativeSelect>
            </label>
          )}
          {(action === "create" || action === "move") && (
            <label className="block space-y-1 text-sm">
              <span>Parent page</span>
              <NativeSelect value={parent} onChange={(event) => { setParent(event.target.value); setPosition(null); }}>
                <option value="">Section root</option>
                {pages.filter((item) => item.section === section && !excluded.has(item.id)).map((item) => (
                  <option key={item.id} value={item.id}>{item.title ?? item.slug}</option>
                ))}
              </NativeSelect>
            </label>
          )}
          {action === "move" && (
            <label className="block space-y-1 text-sm">
              <span>Position</span>
              <NativeSelect value={position ?? defaultPosition} onChange={(event) => setPosition(Number(event.target.value))}>
                {siblings.map((item, index) => <option key={item.id} value={index}>Before {item.title ?? item.slug}</option>)}
                <option value={siblings.length}>Last</option>
              </NativeSelect>
            </label>
          )}
          {showKeeper && (
            <label className="block space-y-1 text-sm">
              <span>Keeper</span>
              <NativeSelect value={keeper} disabled={agents.isPending || agents.isError} onChange={(event) => setKeeper(event.target.value)}>
                <option value="">No keeper</option>
                {agents.data?.map((agent) => <option key={agent.id} value={agent.id}>{agent.name}</option>)}
              </NativeSelect>
              {agents.isError && <span role="alert" className="block text-destructive">{agents.error.message}</span>}
            </label>
          )}
          {action === "archive" && <p className="text-sm text-muted-foreground">Archive {page?.title ?? page?.slug}? Its document history is retained.</p>}
          {mutation.isError && <p role="alert" className="text-sm text-destructive">{mutation.error.message}</p>}
          <DialogFooter>
            <Button type="button" variant="outline" onClick={close} disabled={mutation.isPending}>Cancel</Button>
            <Button type="submit" variant={action === "archive" ? "destructive" : "default"}
              disabled={mutation.isPending || (action === "keeper" && !agents.isSuccess)}>
              {action === "archive" ? "Archive" : action === "create" ? "Create page" : "Save"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

function CompanyWiki({ companyId }: { companyId: string }) {
  const { page: reference } = useParams();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const [action, setAction] = useState<Action | null>(null);
  const key = ["wiki", companyId] as const;
  const list = useQuery({ queryKey: [...key, "list"], queryFn: () => wikiApi.list(companyId) });
  const pages = list.data ?? noPages;
  const selected = reference ?? pages.find((item) => item.section === "company")?.slug ?? pages[0]?.slug;
  const detail = useQuery({
    queryKey: [...key, "page", selected], queryFn: () => wikiApi.get(companyId, selected!), enabled: !!selected,
  });
  const page = detail.data;

  function saved(result?: WikiPage) {
    setAction(null);
    if (result) queryClient.setQueryData([...key, "page", result.slug], result);
    void queryClient.invalidateQueries({ queryKey: key });
    navigate(result ? wikiHref(result.slug) : "/wiki");
  }

  if (list.isPending) return <PageSkeleton />;
  if (list.isError) return <QueryErrorState error={list.error} />;
  return (
    <div className="flex min-h-0 flex-1 flex-col md:flex-row">
      <aside className="shrink-0 overflow-auto border-b border-border p-4 md:w-64 md:border-b-0 md:border-r">
        <div className="mb-4 flex items-center justify-between gap-2">
          <h1 className="text-base font-semibold">Wiki</h1>
          <Button size="sm" variant="outline" onClick={() => setAction("create")}><Plus /> New page</Button>
        </div>
        <WikiTree pages={pages} currentId={page?.id} />
      </aside>
      <main className="min-w-0 flex-1 overflow-auto p-5 md:p-8">
        {selected && detail.isPending && <PageSkeleton />}
        {detail.isError && <QueryErrorState error={detail.error} />}
        {!selected && <p className="text-sm text-muted-foreground">Create a page to start the company Wiki.</p>}
        {page && (
          <article className="mx-auto max-w-5xl">
            <header className="mb-6 flex items-start justify-between gap-3">
              <div className="min-w-0">
                <h1 className="break-words text-2xl font-semibold">{page.title ?? page.slug}</h1>
                <p className="mt-1 text-sm text-muted-foreground">{page.keeper ? `Kept by ${page.keeper.name}` : "No keeper"}</p>
              </div>
              {page.canWrite && (
                <div className="flex items-center gap-1">
                  {!page.lockedAt && <Button size="sm" variant="outline" onClick={() => setAction("edit")}>Edit</Button>}
                  <DropdownMenu>
                    <DropdownMenuTrigger asChild>
                      <Button size="icon" variant="ghost" aria-label="Page actions"><MoreHorizontal /></Button>
                    </DropdownMenuTrigger>
                    <DropdownMenuContent align="end">
                      <DropdownMenuItem onSelect={() => setAction("move")}>Move or reorder</DropdownMenuItem>
                      <DropdownMenuItem onSelect={() => setAction("keeper")}>Change keeper</DropdownMenuItem>
                      <DropdownMenuItem onSelect={() => setAction("archive")}>Archive page</DropdownMenuItem>
                    </DropdownMenuContent>
                  </DropdownMenu>
                </div>
              )}
            </header>
            {page.body ? <WikiBody key={page.id} body={page.body} /> : <p className="text-sm text-muted-foreground">This page is empty.</p>}
          </article>
        )}
      </main>
      {action && <PageForm key={`${action}:${page?.id}`} companyId={companyId} action={action} page={page} pages={pages} close={() => setAction(null)} saved={saved} />}
    </div>
  );
}

export function Wiki() {
  const { selectedCompanyId } = useCompany();
  const { setBreadcrumbs } = useBreadcrumbs();
  useEffect(() => setBreadcrumbs([{ label: "Wiki" }]), [setBreadcrumbs]);
  return selectedCompanyId ? <CompanyWiki key={selectedCompanyId} companyId={selectedCompanyId} /> : null;
}
