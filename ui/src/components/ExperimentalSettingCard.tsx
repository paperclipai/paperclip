import type { ReactNode } from "react";
import { Card } from "@/components/ui/card";

export function ExperimentalSettingCard({
  id,
  title,
  titleId,
  heading: Heading = "h2",
  badge,
  toggle,
  children,
}: {
  id?: string;
  title: string;
  titleId?: string;
  heading?: "h2" | "h3";
  badge?: ReactNode;
  toggle: ReactNode;
  children: ReactNode;
}) {
  return (
    <Card id={id} className="scroll-mt-4 gap-1.5 rounded-2xl border-0 bg-muted/50 p-4 sm:p-5">
      <div className="flex items-start justify-between gap-4">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <Heading id={titleId} className="text-sm font-semibold wrap-anywhere">{title}</Heading>
          {badge}
        </div>
        {toggle}
      </div>
      <div className="max-w-5xl space-y-1.5 text-pretty text-sm text-muted-foreground wrap-anywhere">
        {children}
      </div>
    </Card>
  );
}
