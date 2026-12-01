import type { LucideIcon } from "lucide-react";
import type { ReactNode } from "react";
import { Link } from "@/lib/router";
import { Card } from "./ui/card";

interface MetricCardProps {
  icon: LucideIcon;
  value: string | number;
  label: string;
  description?: ReactNode;
  to?: string;
  onClick?: () => void;
  /** Use the shared bordered Card surface instead of an unframed metric. */
  appearance?: "plain" | "card";
}

export function MetricCard({ value, label, description, to, onClick, appearance = "plain" }: MetricCardProps) {
  const isClickable = !!(to || onClick);

  const content = (
    // Label, then the number, then what it means. The icon prop is kept for
    // callers but not drawn: it repeated the label and carried no meaning.
    <div className="min-w-0">
      <p className="text-xs font-medium text-muted-foreground">{label}</p>
      <p className="mt-2 text-2xl sm:text-3xl font-semibold tracking-tight tabular-nums text-foreground">
        {value}
      </p>
      {description && (
        <div className="mt-2 hidden text-xs tabular-nums text-muted-foreground sm:block">{description}</div>
      )}
    </div>
  );
  const surfaceClassName = `h-full px-4 py-4 sm:px-5 sm:py-5 transition-colors${isClickable ?" hover:bg-accent/40 cursor-pointer" : ""}`;
  const inner = appearance === "card"
    ? <Card elevation="low" className={surfaceClassName}>{content}</Card>
    : <div className={surfaceClassName}>{content}</div>;

  if (to) {
    return (
      <Link to={to} className="no-underline text-inherit h-full" onClick={onClick}>
        {inner}
      </Link>
    );
  }

  if (onClick) {
    return (
      <div className="h-full" onClick={onClick}>
        {inner}
      </div>
    );
  }

  return inner;
}
