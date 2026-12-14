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
    const markup = renderToStaticMarkup(
      <Indicator agentRef="agent-1" runId="run-1" liveCount={15} />,
    );

    expect(markup).toContain("Live (15)");
    expect(markup).toContain("whitespace-nowrap");
    expect(markup).toContain("shrink-0");
  });
});
