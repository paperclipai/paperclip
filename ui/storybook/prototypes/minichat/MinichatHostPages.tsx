import type { ReactNode } from "react";
import type { Agent } from "@paperclipai/shared";
import {
  Calendar,
  CheckCircle2,
  Database,
  FileText,
  Filter,
  FolderOpen,
  Inbox,
  ListTodo,
  MessageSquare,
  Play,
  Plus,
  Repeat,
  Search,
  Settings,
  Sliders,
  Sparkles,
  Wrench,
} from "lucide-react";
import { AgentAvatar } from "@/components/AgentAvatar";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import type { MinichatHostPageId } from "./minichat-types";

interface HostShellProps {
  breadcrumbs: string[];
  activeNav: "records" | "agents" | "routines" | "skills";
  toolbarExtra?: ReactNode;
  minichatTrigger: ReactNode;
  children: ReactNode;
}

function PaperclipAppBackdrop({
  breadcrumbs,
  activeNav,
  toolbarExtra,
  minichatTrigger,
  children,
}: HostShellProps) {
  const navItems: Array<{
    id: HostShellProps["activeNav"] | "inbox" | "tasks" | "chat";
    label: string;
    icon: typeof Inbox;
  }> = [
    { id: "chat", label: "Chat", icon: MessageSquare },
    { id: "tasks", label: "Tasks", icon: ListTodo },
    { id: "inbox", label: "Inbox", icon: Inbox },
    { id: "records", label: "Records", icon: Database },
    { id: "routines", label: "Routines", icon: Repeat },
    { id: "agents", label: "Agents", icon: Sparkles },
    { id: "skills", label: "Skills", icon: Wrench },
  ];

  return (
    <div className="flex h-full min-h-[680px] w-full bg-background text-foreground">
      {/* Compact Sidebar Rail */}
      <aside className="hidden w-52 shrink-0 flex-col border-r border-border bg-sidebar px-2.5 py-3 md:flex">
        <div className="mb-3 flex items-center gap-2 px-2">
          <span className="flex size-6 items-center justify-center rounded-md bg-primary text-xs font-semibold text-primary-foreground">
            P
          </span>
          <span className="truncate text-sm font-semibold text-sidebar-foreground">
            Paperclip
          </span>
        </div>
        <nav className="space-y-0.5" aria-label="Primary">
          {navItems.map((item) => {
            const Icon = item.icon;
            const active = item.id === activeNav;
            return (
              <div
                key={item.id}
                className={
                  active
                    ? "flex items-center gap-2 rounded-nav bg-sidebar-accent px-2.5 py-1.5 text-label font-label text-sidebar-accent-foreground"
                    : "flex items-center gap-2 rounded-nav px-2.5 py-1.5 text-label text-muted-foreground"
                }
              >
                <Icon className="size-4 shrink-0" aria-hidden="true" />
                <span>{item.label}</span>
              </div>
            );
          })}
        </nav>
        <div className="mt-auto border-t border-sidebar-border pt-2">
          <div className="flex items-center gap-2 rounded-nav px-2.5 py-1.5 text-label text-muted-foreground">
            <Settings className="size-4 shrink-0" aria-hidden="true" />
            <span>Settings</span>
          </div>
        </div>
      </aside>

      {/* Main Content Area */}
      <div className="flex min-w-0 flex-1 flex-col">
        {/* Top Breadcrumb + Action Bar */}
        <header className="flex h-12 shrink-0 items-center justify-between gap-3 border-b border-border bg-background px-4">
          <div className="flex min-w-0 items-center gap-1.5 text-sm">
            {breadcrumbs.map((crumb, index) => (
              <span key={crumb} className="flex min-w-0 items-center gap-1.5">
                {index > 0 && <span className="text-muted-foreground/60">/</span>}
                <span
                  className={
                    index === breadcrumbs.length - 1
                      ? "truncate font-medium text-foreground"
                      : "truncate text-muted-foreground"
                  }
                >
                  {crumb}
                </span>
              </span>
            ))}
          </div>
          <div className="flex shrink-0 items-center gap-2">
            {toolbarExtra}
            {minichatTrigger}
          </div>
        </header>

        <main className="flex-1 overflow-y-auto px-6 py-5">{children}</main>
      </div>
    </div>
  );
}

export function MinichatHostPage({
  page,
  agents,
  minichatTrigger,
}: {
  page: MinichatHostPageId;
  agents: Agent[];
  minichatTrigger: ReactNode;
}) {
  if (page === "record") {
    return (
      <PaperclipAppBackdrop
        breadcrumbs={["Records", "CRM", "Accounts", "Acme Corp — Enterprise Renewal"]}
        activeNav="records"
        toolbarExtra={
          <Button type="button" variant="outline" size="sm" className="h-8 text-xs">
            Link task
          </Button>
        }
        minichatTrigger={minichatTrigger}
      >
        <div className="max-w-2xl space-y-6">
          <div className="space-y-1.5">
            <div className="flex items-center gap-2">
              <FileText className="size-4 text-muted-foreground" aria-hidden="true" />
              <span className="font-mono text-xs text-muted-foreground">rec_01j9x4k8m2</span>
              <Badge variant="secondary" className="text-xs">
                Negotiation
              </Badge>
            </div>
            <h1 className="text-section font-semibold tracking-title">
              Acme Corp — Enterprise Renewal
            </h1>
          </div>

          <div className="grid grid-cols-1 gap-2 rounded-xl border border-border bg-card p-4 text-sm sm:grid-cols-2">
            <div className="space-y-0.5">
              <div className="text-xs text-muted-foreground">Database</div>
              <div className="font-mono text-xs">crm/accounts</div>
            </div>
            <div className="space-y-0.5">
              <div className="text-xs text-muted-foreground">Annual Recurring Revenue</div>
              <div className="font-mono text-xs font-medium">$148,000</div>
            </div>
            <div className="space-y-0.5">
              <div className="text-xs text-muted-foreground">Renewal Date</div>
              <div className="text-xs">May 15, 2026</div>
            </div>
            <div className="space-y-0.5">
              <div className="text-xs text-muted-foreground">Linked Tasks</div>
              <div className="font-mono text-xs text-(--info)">PAP-412 · Security review</div>
            </div>
          </div>

          <div className="space-y-2">
            <h2 className="text-sm font-semibold">Renewal notes</h2>
            <p className="text-sm leading-relaxed text-muted-foreground">
              Security team requested the updated SOC-2 Type II addendum before legal redlines close.
              Procurement also asked to confirm 240 SSO seats with quarterly true-up.
            </p>
          </div>
        </div>
      </PaperclipAppBackdrop>
    );
  }

  if (page === "database") {
    const rows = [
      { name: "Acme Corp — Enterprise Renewal", stage: "Negotiation", arr: "$148,000", touch: "2d ago" },
      { name: "Northwind Logistics", stage: "Negotiation", arr: "$92,000", touch: "14d ago" },
      { name: "Helios Bio", stage: "Negotiation", arr: "$64,000", touch: "12d ago" },
      { name: "Kestrel Labs", stage: "Negotiation", arr: "$41,000", touch: "11d ago" },
      { name: "Vanguard Robotics", stage: "Negotiation", arr: "$115,000", touch: "1d ago" },
    ];
    return (
      <PaperclipAppBackdrop
        breadcrumbs={["Records", "CRM", "Accounts"]}
        activeNav="records"
        toolbarExtra={
          <Button type="button" size="sm" className="h-8 gap-1.5 text-xs">
            <Plus className="size-3.5" aria-hidden="true" />
            New record
          </Button>
        }
        minichatTrigger={minichatTrigger}
      >
        <div className="space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <h1 className="text-section font-semibold tracking-title">CRM / Accounts</h1>
              <p className="text-xs text-muted-foreground">
                Active renewal pipeline · 14 matching records
              </p>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <div className="inline-flex items-center gap-1.5 rounded-md border border-border bg-muted/40 px-2.5 py-1 text-xs text-muted-foreground">
              <Search className="size-3.5" aria-hidden="true" />
              <span>Filter accounts…</span>
            </div>
            <Badge variant="secondary" className="gap-1 text-xs">
              <Filter className="size-3" aria-hidden="true" />
              Stage = Negotiation
            </Badge>
            <Badge variant="outline" className="text-xs text-muted-foreground">
              View: Pipeline (Table)
            </Badge>
          </div>

          <div className="overflow-hidden rounded-xl border border-border bg-card">
            <table className="w-full text-left text-xs">
              <thead className="border-b border-border bg-muted/40 text-muted-foreground">
                <tr>
                  <th className="px-3.5 py-2.5 font-medium">Account</th>
                  <th className="px-3.5 py-2.5 font-medium">Stage</th>
                  <th className="px-3.5 py-2.5 font-medium">ARR</th>
                  <th className="px-3.5 py-2.5 font-medium">Last touch</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-border">
                {rows.map((row) => (
                  <tr key={row.name} className="hover:bg-muted/30">
                    <td className="px-3.5 py-2.5 font-medium text-foreground">{row.name}</td>
                    <td className="px-3.5 py-2.5">
                      <Badge variant="secondary" className="text-[11px]">
                        {row.stage}
                      </Badge>
                    </td>
                    <td className="px-3.5 py-2.5 font-mono text-muted-foreground">{row.arr}</td>
                    <td className="px-3.5 py-2.5 text-muted-foreground">{row.touch}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      </PaperclipAppBackdrop>
    );
  }

  if (page === "agent_config") {
    const codex = agents.find((a) => a.id === "agent-codex") ?? agents[0];
    return (
      <PaperclipAppBackdrop
        breadcrumbs={["Agents", codex?.name ?? "CodexCoder", "Configuration"]}
        activeNav="agents"
        toolbarExtra={
          <Button type="button" variant="outline" size="sm" className="h-8 text-xs">
            Test runtime
          </Button>
        }
        minichatTrigger={minichatTrigger}
      >
        <div className="max-w-2xl space-y-5">
          <div className="flex items-center gap-3">
            {codex && <AgentAvatar agent={codex} size={40} />}
            <div>
              <h1 className="text-section font-semibold tracking-title">
                {codex?.name ?? "CodexCoder"}
              </h1>
              <p className="text-xs text-muted-foreground">
                Harness &amp; Runtime · codex_local · gpt-5.4
              </p>
            </div>
          </div>

          <div className="space-y-3 rounded-xl border border-border bg-card p-4 text-sm">
            <div className="flex items-center gap-2 font-medium">
              <Sliders className="size-4 text-muted-foreground" aria-hidden="true" />
              <span>Execution limits</span>
            </div>
            <div className="grid grid-cols-2 gap-3 text-xs">
              <div className="rounded-lg bg-muted/40 p-3">
                <div className="text-muted-foreground">Model</div>
                <div className="mt-0.5 font-mono font-medium">gpt-5.4 · medium</div>
              </div>
              <div className="rounded-lg bg-muted/40 p-3">
                <div className="text-muted-foreground">Max turns / heartbeat</div>
                <div className="mt-0.5 font-mono font-medium">40</div>
              </div>
            </div>
          </div>
        </div>
      </PaperclipAppBackdrop>
    );
  }

  if (page === "routine") {
    return (
      <PaperclipAppBackdrop
        breadcrumbs={["Routines", "Daily Support Triage"]}
        activeNav="routines"
        toolbarExtra={
          <Button type="button" size="sm" className="h-8 gap-1.5 text-xs">
            <Play className="size-3.5" aria-hidden="true" />
            Run now
          </Button>
        }
        minichatTrigger={minichatTrigger}
      >
        <div className="max-w-2xl space-y-5">
          <div className="space-y-1.5">
            <div className="flex items-center gap-2 text-xs text-muted-foreground">
              <Calendar className="size-3.5" aria-hidden="true" />
              <span>Weekdays · 9:00 AM PT</span>
              <span>·</span>
              <span className="inline-flex items-center gap-1 text-(--success)">
                <CheckCircle2 className="size-3.5" aria-hidden="true" />
                Last run succeeded
              </span>
            </div>
            <h1 className="text-section font-semibold tracking-title">Daily Support Triage</h1>
          </div>

          <div className="space-y-2 rounded-xl border border-border bg-card p-4 text-sm">
            <h2 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
              Instructions
            </h2>
            <p className="leading-relaxed text-muted-foreground">
              Review open Plain threads created in the last 24 hours, group P1 incidents, and post a
              concise morning digest with owner recommendations.
            </p>
          </div>
        </div>
      </PaperclipAppBackdrop>
    );
  }

  return (
    <PaperclipAppBackdrop
      breadcrumbs={["Skills", "paperclip-records"]}
      activeNav="skills"
      toolbarExtra={
        <Button type="button" variant="outline" size="sm" className="h-8 gap-1.5 text-xs">
          <FolderOpen className="size-3.5" aria-hidden="true" />
          Open in Studio
        </Button>
      }
      minichatTrigger={minichatTrigger}
    >
      <div className="max-w-2xl space-y-5">
        <div className="space-y-1.5">
          <div className="flex items-center gap-2">
            <Badge variant="secondary" className="font-mono text-xs">
              paperclip-records
            </Badge>
            <span className="text-xs text-muted-foreground">Assigned to 4 agents</span>
          </div>
          <h1 className="text-section font-semibold tracking-title">Paperclip Records</h1>
          <p className="text-sm text-muted-foreground">
            Read, query, idempotently upsert, link, and evolve company Record Databases using native
            record tools.
          </p>
        </div>

        <div className="rounded-xl border border-border bg-card p-4 font-mono text-xs leading-relaxed text-muted-foreground">
          <div>## 3. Idempotent syncs</div>
          <div className="mt-1">
            Always prefer <span className="text-foreground">upsert_record</span> with{" "}
            <span className="text-foreground">externalRef</span> or{" "}
            <span className="text-foreground">recordKey</span> when syncing from external systems.
          </div>
        </div>
      </div>
    </PaperclipAppBackdrop>
  );
}
