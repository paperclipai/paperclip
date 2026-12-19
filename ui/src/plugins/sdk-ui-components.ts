import { createElement, useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { usePluginAction } from "./bridge.js";

export type PluginTimeseriesDataPoint = {
  timestamp: string;
  value: number;
  label?: string;
};

export type PluginTimeseriesChartProps = {
  data: PluginTimeseriesDataPoint[];
  title?: string;
  yLabel?: string;
  type?: "line" | "bar";
  height?: number;
  loading?: boolean;
};

function parseChartTimestamp(value: string): number {
  const trimmed = value.trim();
  if (!trimmed) return Number.NaN;
  if (/^-?\d+(\.\d+)?$/.test(trimmed)) {
    const numeric = Number(trimmed);
    return Number.isFinite(numeric) ? numeric : Number.NaN;
  }
  const parsed = Date.parse(trimmed);
  return Number.isFinite(parsed) ? parsed : Number.NaN;
}

export function PluginSdkTimeseriesChart({
  data,
  title,
  yLabel,
  type = "line",
  height = 200,
  loading,
}: PluginTimeseriesChartProps) {
  const chartHeight = typeof height === "number" && Number.isFinite(height) && height > 0 ? height : 200;
  const header = title || yLabel
    ? createElement(
        "div",
        { className: "flex items-baseline justify-between gap-2" },
        title ? createElement("div", { className: "text-xs font-medium text-muted-foreground" }, title) : createElement("span"),
        yLabel ? createElement("div", { className: "text-xs text-muted-foreground tabular-nums" }, yLabel) : null,
      )
    : null;

  if (loading) {
    return createElement(
      "div",
      { className: "space-y-2 rounded-md border bg-card p-3" },
      header,
      createElement("div", { className: "text-sm text-muted-foreground" }, "Loading..."),
    );
  }
  if (!data.length) {
    return createElement(
      "div",
      { className: "space-y-2 rounded-md border bg-card p-3" },
      header,
      createElement("div", { className: "text-sm text-muted-foreground" }, "No data."),
    );
  }

  const values = data.map((point) => (Number.isFinite(point.value) ? point.value : 0));
  const count = data.length;
  const lineMin = Math.min(...values);
  const lineMax = Math.max(...values);
  const lineRange = lineMax - lineMin;
  const toLineY = (val: number) => (lineRange === 0 ? 50 : 90 - ((val - lineMin) / lineRange) * 80);

  const barMin = Math.min(0, ...values);
  const barMax = Math.max(0, ...values);
  const barRange = barMax - barMin;
  const toBarY = (val: number) => (barRange === 0 ? 90 : 90 - ((val - barMin) / barRange) * 80);
  const zeroY = toBarY(0);

  const parsedTimestamps = data.map((point) => parseChartTimestamp(point.timestamp));
  const hasTimeScale = count > 1 && parsedTimestamps.every(Number.isFinite);
  const minTs = hasTimeScale ? Math.min(...parsedTimestamps) : 0;
  const maxTs = hasTimeScale ? Math.max(...parsedTimestamps) : 0;
  const tsRange = maxTs - minTs;
  const toLineX = (index: number) => {
    if (count === 1) return 50;
    if (hasTimeScale && tsRange > 0) {
      return 4 + ((parsedTimestamps[index]! - minTs) / tsRange) * 92;
    }
    return 4 + (index / (count - 1)) * 92;
  };

  const visual = type === "bar"
    ? data.map((point, index) => {
        const val = Number.isFinite(point.value) ? point.value : 0;
        const slotWidth = 100 / count;
        const barWidth = Math.max(2, slotWidth * 0.65);
        const x = index * slotWidth + (slotWidth - barWidth) / 2;
        const valY = toBarY(val);
        const barHeight = val === 0 ? 2 : Math.max(2, Math.abs(zeroY - valY));
        const y = val === 0 ? zeroY - 1 : Math.min(zeroY, valY);
        return createElement(
          "rect",
          {
            key: `${point.timestamp}-${index}`,
            x: x.toFixed(2),
            y: y.toFixed(2),
            width: barWidth.toFixed(2),
            height: barHeight.toFixed(2),
            rx: 1,
            style: { fill: "var(--chart-1)" },
          },
          createElement("title", null, `${point.label ?? point.timestamp}: ${point.value}`),
        );
      })
    : [
        count > 1
          ? createElement("polyline", {
              key: "line",
              fill: "none",
              stroke: "var(--chart-1)",
              strokeWidth: 2,
              vectorEffect: "non-scaling-stroke",
              points: data
                .map((point, index) => {
                  const x = toLineX(index);
                  const y = toLineY(Number.isFinite(point.value) ? point.value : 0);
                  return `${x.toFixed(2)},${y.toFixed(2)}`;
                })
                .join(" "),
            })
          : null,
        ...data.map((point, index) => {
          const x = toLineX(index);
          const y = toLineY(Number.isFinite(point.value) ? point.value : 0);
          return createElement(
            "circle",
            {
              key: `${point.timestamp}-${index}`,
              cx: x.toFixed(2),
              cy: y.toFixed(2),
              r: 2.5,
              style: { fill: "var(--chart-1)" },
            },
            createElement("title", null, `${point.label ?? point.timestamp}: ${point.value}`),
          );
        }),
      ];

  const first = data[0]!;
  const last = data[data.length - 1]!;

  return createElement(
    "div",
    { className: "space-y-2 rounded-md border bg-card p-3" },
    header,
    createElement(
      "svg",
      {
        viewBox: "0 0 100 100",
        preserveAspectRatio: "none",
        role: "img",
        "aria-label": title ?? yLabel ?? "Timeseries chart",
        className: "w-full overflow-visible",
        style: { height: `${chartHeight}px` },
      },
      ...visual,
    ),
    createElement(
      "div",
      { className: "flex items-center justify-between gap-2 font-mono text-xs text-muted-foreground tabular-nums" },
      createElement("span", null, first.label ?? first.timestamp),
      count > 1 ? createElement("span", null, last.label ?? last.timestamp) : null,
    ),
  );
}

export type PluginActionBarItem = {
  label: string;
  actionKey: string;
  params?: Record<string, unknown>;
  variant?: "default" | "primary" | "destructive";
  confirm?: boolean;
  confirmMessage?: string;
};

export type PluginActionBarProps = {
  actions: PluginActionBarItem[];
  onSuccess?: (actionKey: string, result: unknown) => void;
  onError?: (actionKey: string, error: unknown) => void;
};

function formatActionErrorMessage(error: unknown): string {
  if (typeof error === "string" && error.trim()) return error.trim();
  if (error && typeof error === "object" && "message" in error && typeof (error as { message?: unknown }).message === "string") {
    const message = (error as { message: string }).message.trim();
    if (message) return message;
  }
  return "Action failed.";
}

function PluginSdkActionBarButton({
  item,
  onSuccess,
  onError,
}: {
  item: PluginActionBarItem;
  onSuccess?: (actionKey: string, result: unknown) => void;
  onError?: (actionKey: string, error: unknown) => void;
}) {
  const invokeAction = usePluginAction(item.actionKey);
  const [pending, setPending] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  const runAction = async () => {
    setPending(true);
    setErrorMessage(null);
    try {
      const result = await invokeAction(item.params);
      setConfirming(false);
      onSuccess?.(item.actionKey, result);
    } catch (error) {
      setConfirming(false);
      if (onError) {
        onError(item.actionKey, error);
      } else {
        setErrorMessage(formatActionErrorMessage(error));
      }
    } finally {
      setPending(false);
    }
  };

  const control = confirming
    ? createElement(
        "div",
        { className: "inline-flex flex-wrap items-center gap-1.5 rounded-md border bg-muted/30 px-2 py-1" },
        item.confirmMessage
          ? createElement("span", { className: "text-xs text-muted-foreground" }, item.confirmMessage)
          : null,
        createElement(
          Button,
          {
            type: "button",
            size: "xs",
            variant: item.variant === "destructive" ? "destructive" : "default",
            disabled: pending,
            onClick: () => {
              void runAction();
            },
          },
          "Confirm",
        ),
        createElement(
          Button,
          {
            type: "button",
            size: "xs",
            variant: "ghost",
            disabled: pending,
            onClick: () => setConfirming(false),
          },
          "Cancel",
        ),
      )
    : createElement(
        Button,
        {
          type: "button",
          size: "sm",
          variant: item.variant === "primary" ? "default" : item.variant === "destructive" ? "destructive" : "outline",
          disabled: pending,
          onClick: () => {
            setErrorMessage(null);
            if (item.confirm) setConfirming(true);
            else void runAction();
          },
        },
        item.label,
      );

  if (!errorMessage) return control;

  return createElement(
    "div",
    { className: "inline-flex flex-wrap items-center gap-2" },
    control,
    createElement("span", { role: "alert", className: "text-xs text-destructive" }, errorMessage),
  );
}

export function PluginSdkActionBar({ actions, onSuccess, onError }: PluginActionBarProps) {
  return createElement(
    "div",
    { className: "flex flex-wrap items-center gap-2" },
    actions.map((item, index) =>
      createElement(PluginSdkActionBarButton, {
        key: `${item.actionKey}-${index}`,
        item,
        onSuccess,
        onError,
      }),
    ),
  );
}

export type PluginLogViewEntry = {
  timestamp: string;
  level: "info" | "warn" | "error" | "debug";
  message: string;
  meta?: Record<string, unknown>;
};

export type PluginLogViewProps = {
  entries: PluginLogViewEntry[];
  maxHeight?: string;
  autoScroll?: boolean;
  loading?: boolean;
};

export function PluginSdkLogView({
  entries,
  maxHeight = "400px",
  autoScroll = true,
  loading,
}: PluginLogViewProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const lastEntry = entries[entries.length - 1];

  useEffect(() => {
    if (autoScroll && containerRef.current) {
      containerRef.current.scrollTop = containerRef.current.scrollHeight;
    }
  }, [autoScroll, entries, entries.length, lastEntry?.timestamp, lastEntry?.message]);

  const levelTone = (level: PluginLogViewEntry["level"]) => {
    if (level === "error") return { className: "text-destructive" };
    if (level === "warn") return { style: { color: "var(--status-task-todo)" } };
    if (level === "debug") return { className: "text-muted-foreground" };
    return { className: "text-foreground" };
  };

  return createElement(
    "div",
    {
      ref: containerRef,
      role: "log",
      className: "space-y-1 overflow-auto rounded-md border bg-muted/30 p-2 font-mono text-xs",
      style: { maxHeight },
    },
    loading && !entries.length
      ? createElement("div", { className: "text-muted-foreground" }, "Loading...")
      : !entries.length
        ? createElement("div", { className: "text-muted-foreground" }, "No log entries.")
        : entries.map((entry, index) => {
            const tone = levelTone(entry.level);
            return createElement(
              "div",
              { key: `${entry.timestamp}-${index}`, className: "flex items-baseline gap-2 leading-relaxed" },
              createElement("span", { className: "shrink-0 text-muted-foreground tabular-nums" }, entry.timestamp),
              createElement(
                "span",
                {
                  className: `shrink-0 uppercase ${tone.className ?? ""}`.trim(),
                  style: tone.style,
                },
                entry.level,
              ),
              createElement("span", { className: "min-w-0 whitespace-pre-wrap break-words" }, entry.message),
              entry.meta && Object.keys(entry.meta).length > 0
                ? createElement("span", { className: "text-muted-foreground" }, JSON.stringify(entry.meta))
                : null,
            );
          }),
  );
}
