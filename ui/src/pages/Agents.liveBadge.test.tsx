// @vitest-environment jsdom
import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { LiveRunIndicator } from "./Agents";
import { LiveRunIndicator as ProductionLiveRunIndicator } from "./Agents.production";

vi.mock("@/lib/router", () => ({
  Link: ({
    children,
    to,
    className,
  }: {
    children: ReactNode;
    to: string;
    className?: string;
  }) => (
    <a href={to} className={className}>
      {children}
    </a>
  ),
  useLocation: () => ({ pathname: "/agents/all", search: "", hash: "" }),
  useNavigate: () => vi.fn(),
  useParams: () => ({}),
}));

describe.each([
  ["Agents", LiveRunIndicator],
  ["Agents.production", ProductionLiveRunIndicator],
])("%s LiveRunIndicator", (_label, Indicator) => {
  it("prevents the live badge and count from wrapping", () => {
    const container = document.createElement("div");
    container.innerHTML = renderToStaticMarkup(
      <Indicator agentRef="agent-1" runId="run-1" liveCount={15} />,
    );

    const link = container.querySelector("a");
    expect(link).not.toBeNull();
    expect(link?.classList.contains("inline-flex")).toBe(true);
    expect(link?.classList.contains("shrink-0")).toBe(true);
    expect(link?.classList.contains("whitespace-nowrap")).toBe(true);

    const [dot, label] = Array.from(link?.children ?? []);
    expect(dot?.tagName).toBe("SPAN");
    expect(dot?.classList.contains("shrink-0")).toBe(true);

    expect(label?.tagName).toBe("SPAN");
    expect(label?.textContent).toBe("Live (15)");
    expect(label?.classList.contains("whitespace-nowrap")).toBe(true);
  });
});
