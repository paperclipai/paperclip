import { useMemo, useState } from "react";
import { ChevronLeft, ChevronRight } from "lucide-react";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";

const WEEKDAYS = ["Su", "Mo", "Tu", "We", "Th", "Fr", "Sa"];

export function toDateValue(date: Date): string {
  return [date.getFullYear(), date.getMonth() + 1, date.getDate()].map((part) => String(part).padStart(2, "0")).join("-");
}

function monthDays(month: Date): Date[] {
  const first = new Date(month.getFullYear(), month.getMonth(), 1);
  return Array.from({ length: 42 }, (_, index) => new Date(first.getFullYear(), first.getMonth(), index + 1 - first.getDay()));
}

export function MonthCalendar({ value, onSelect }: { value: string; onSelect: (value: string) => void }) {
  const selected = /^\d{4}-\d{2}-\d{2}$/.test(value) ? value : toDateValue(new Date());
  const [month, setMonth] = useState(() => {
    const [year, monthNumber] = selected.split("-").map(Number);
    return new Date(year!, monthNumber! - 1, 1);
  });
  const days = useMemo(() => monthDays(month), [month]);
  const today = toDateValue(new Date());
  const move = (delta: number) => setMonth((current) => new Date(current.getFullYear(), current.getMonth() + delta, 1));
  return (
    <div className="space-y-2">
      <div className="flex items-center justify-between">
        <Button type="button" variant="ghost" size="icon-xs" aria-label="Previous month" onClick={() => move(-1)}>
          <ChevronLeft aria-hidden />
        </Button>
        <span className="text-sm font-medium" aria-live="polite">
          {month.toLocaleDateString("en-US", { month: "long", year: "numeric" })}
        </span>
        <Button type="button" variant="ghost" size="icon-xs" aria-label="Next month" onClick={() => move(1)}>
          <ChevronRight aria-hidden />
        </Button>
      </div>
      <div className="grid grid-cols-7 gap-0.5 text-center text-xs">
        {WEEKDAYS.map((day) => <span key={day} className="py-1 text-muted-foreground">{day}</span>)}
        {days.map((day) => {
          const dayValue = toDateValue(day);
          return (
            <button
              key={dayValue}
              type="button"
              aria-label={day.toLocaleDateString("en-US", { dateStyle: "long" })}
              aria-pressed={dayValue === selected}
              className={cn(
                "size-8 rounded-md outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring",
                day.getMonth() !== month.getMonth() && "text-muted-foreground opacity-60",
                dayValue === today && "font-semibold text-info",
                dayValue === selected && "bg-selected",
              )}
              onClick={() => onSelect(dayValue)}
            >
              {day.getDate()}
            </button>
          );
        })}
      </div>
      <Button type="button" variant="ghost" size="xs" className="w-full" onClick={() => onSelect(today)}>Today</Button>
    </div>
  );
}
