import { useEffect, useState } from "react";
import type { Meta, StoryObj } from "@storybook/react-vite";
import { useQueryClient } from "@tanstack/react-query";
import { MobileBottomNav } from "@/components/MobileBottomNav";
import { Badge } from "@/components/ui/badge";
import { Card } from "@/components/ui/card";
import { useMobileNavVisibility } from "@/hooks/useMobileNavVisibility";
import { queryKeys } from "@/lib/queryKeys";
import { useLocation, useNavigate } from "@/lib/router";

const FEED_CARDS = [
  {
    id: "PAP-15014",
    title: "Liquid Glass floating mobile navigation",
    agent: "Designer",
    status: "In review",
    accent: "from-sky-500/25 via-indigo-500/20 to-fuchsia-500/20",
    summary:
      "Suspended rounded capsule with backdrop refraction, specular top highlight, and active liquid lens.",
  },
  {
    id: "PAP-14998",
    title: "Coordinator morning briefing digest",
    agent: "Chief of Staff",
    status: "Live",
    accent: "from-emerald-500/25 via-teal-500/20 to-cyan-500/20",
    summary:
      "Three decisions awaiting review, two active PRs passing CI, zero blocked routines.",
  },
  {
    id: "PAP-14982",
    title: "Audit cold-load time on mobile Safari",
    agent: "Perf Engineer",
    status: "In progress",
    accent: "from-amber-500/25 via-orange-500/20 to-rose-500/20",
    summary:
      "Reduced main-thread hydration cost by 140ms and verified compositor-only scroll chrome.",
  },
  {
    id: "PAP-14971",
    title: "Sync Slack thread summaries to inbox",
    agent: "Ops Bot",
    status: "Done",
    accent: "from-violet-500/25 via-purple-500/20 to-pink-500/20",
    summary:
      "Thread replies now attach directly to linked Paperclip tasks with attribution preserved.",
  },
  {
    id: "PAP-14955",
    title: "Refresh Storybook mobile viewport fixtures",
    agent: "QA Lead",
    status: "In progress",
    accent: "from-blue-500/25 via-cyan-500/20 to-emerald-500/20",
    summary:
      "Added interactive scroll and active-tab stories for light and dark themes.",
  },
  {
    id: "PAP-14940",
    title: "Budget hard-stop guardrail verification",
    agent: "Finance Agent",
    status: "Done",
    accent: "from-rose-500/25 via-pink-500/20 to-amber-500/20",
    summary:
      "Confirmed automatic pause triggers cleanly at 100% monthly spend with clear recovery banner.",
  },
];

function LiquidGlassMobileFeed({ interactiveScroll = true }: { interactiveScroll?: boolean }) {
  const queryClient = useQueryClient();
  const location = useLocation();
  const navigate = useNavigate();
  const navVisible = useMobileNavVisibility(interactiveScroll, location.pathname);
  const [seeded, setSeeded] = useState(false);

  useEffect(() => {
    if (!/\/(chats|issues|decisions)(?:\/|$)/.test(location.pathname)) {
      navigate("/PAP/issues", { replace: true });
    }
  }, [location.pathname, navigate]);

  useEffect(() => {
    queryClient.setQueryData(queryKeys.auth.session, { user: { id: "viewer-storybook" } });
    queryClient.setQueryData(
      queryKeys.agentChats.list("company-storybook", "viewer-storybook"),
      [{ isUnreadForMe: true }, { isUnreadForMe: true }, { isUnreadForMe: true }],
    );
    setSeeded(true);
  }, [queryClient]);

  return (
    <div className="min-h-dvh w-full bg-background text-foreground">
      <header className="sticky top-0 z-20 flex h-12 items-center justify-between border-b border-border/60 bg-background/80 px-4 backdrop-blur-md">
        <div className="flex items-center gap-2">
          <span className="size-2 rounded-full bg-info" />
          <span className="text-sm font-semibold tracking-tight">Paperclip</span>
        </div>
        <span className="font-mono text-xs text-muted-foreground">{location.pathname}</span>
      </header>

      <main
        id="main-content"
        data-mobile-nav={navVisible ? "visible" : "hidden"}
        className="space-y-4 px-4 pt-4 pb-28"
      >
        <div className="rounded-2xl bg-gradient-to-br from-sky-500/20 via-indigo-500/15 to-fuchsia-500/20 p-4 border border-border/60">
          <p className="text-xs font-medium uppercase tracking-wider text-muted-foreground">
            Liquid Glass Mobile Nav
          </p>
          <h1 className="mt-1 text-lg font-semibold tracking-tight">
            Floating translucent capsule
          </h1>
          <p className="mt-1 text-sm text-muted-foreground">
            Scroll down to watch the glass bar refract the cards below and glide away; scroll back up or tap any destination to switch the active lens.
          </p>
        </div>

        {FEED_CARDS.map((card) => (
          <Card key={card.id} className="overflow-hidden border-border/70 p-0">
            <div className={`h-24 w-full bg-gradient-to-r ${card.accent} p-4 flex items-end justify-between`}>
              <span className="rounded-full bg-background/80 px-2.5 py-0.5 font-mono text-xs font-medium backdrop-blur-sm">
                {card.id}
              </span>
              <Badge variant="secondary">{card.status}</Badge>
            </div>
            <div className="space-y-1.5 p-4">
              <div className="text-sm font-semibold leading-snug">{card.title}</div>
              <p className="text-xs leading-relaxed text-muted-foreground">{card.summary}</p>
              <div className="pt-1 text-xs font-medium text-muted-foreground">
                Assigned to {card.agent}
              </div>
            </div>
          </Card>
        ))}
      </main>

      {seeded ? <MobileBottomNav visible={interactiveScroll ? navVisible : true} /> : null}
    </div>
  );
}

const meta = {
  id: "mobile-bottom-nav-liquid-glass",
  title: "Oversight and operation/Navigation, profile, and announcements/Mobile/Bottom Nav (Liquid Glass)",
  component: LiquidGlassMobileFeed,
  globals: {
    viewport: { value: "mobile", isRotated: false },
  },
  parameters: {
    layout: "fullscreen",
    waitForViewport: true,
    docs: {
      description: {
        component:
          "Floating, pill-shaped Liquid Glass mobile bottom navigation over scrolling content, with backdrop refraction, specular rim lighting, active lens highlight, unread badges, and scroll-driven auto-hide.",
      },
    },
    paperclip: {
      capabilities: ["navigation-preferences/navigation"],
      implementation: "production",
      boundary: "fixtures",
    },
  },
} satisfies Meta<typeof LiquidGlassMobileFeed>;

export default meta;

type Story = StoryObj<typeof meta>;

export const LightFloatingGlass: Story = {
  name: "01 · Light floating Liquid Glass",
  globals: { theme: "light", viewport: { value: "mobile", isRotated: false } },
  render: () => <LiquidGlassMobileFeed interactiveScroll />,
};

export const DarkFloatingGlass: Story = {
  name: "02 · Dark floating Liquid Glass",
  globals: { theme: "dark", viewport: { value: "mobile", isRotated: false } },
  render: () => <LiquidGlassMobileFeed interactiveScroll />,
};

export const AlwaysVisiblePinned: Story = {
  name: "03 · Pinned over colorful feed",
  globals: { theme: "light", viewport: { value: "mobile", isRotated: false } },
  render: () => <LiquidGlassMobileFeed interactiveScroll={false} />,
};
