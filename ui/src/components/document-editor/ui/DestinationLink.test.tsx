// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useDocumentLinks } from "@/hooks/useDocumentLinks";
import { DocumentEditorContext, useDocumentEditorEnvironment } from "../document-editor-context";
import { DestinationLink } from "./DestinationLink";

const navigate = vi.hoisted(() => vi.fn());
vi.mock("@/lib/router", () => ({ useNavigate: () => navigate, useActiveCompanyPrefix: () => "ACME" }));
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const AGENT_ID = "11111111-1111-4111-8111-111111111111";

function Destinations({ hrefs }: { hrefs: string[] }) {
  const environment = useDocumentEditorEnvironment();
  return (
    <DocumentEditorContext value={{ ...environment, ...useDocumentLinks() }}>
      {hrefs.map((href) => <DestinationLink key={href} destination={href}>{href}</DestinationLink>)}
    </DocumentEditorContext>
  );
}

describe("DestinationLink", () => {
  let container: HTMLElement;
  let root: Root;
  const render = async (...hrefs: string[]) => {
    await act(async () => root.render(<Destinations hrefs={hrefs} />));
    return Array.from(container.querySelectorAll("a"));
  };
  beforeEach(() => {
    container = document.body.appendChild(document.createElement("div"));
    root = createRoot(container);
    navigate.mockReset();
  });
  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
  });

  it("gives the browser a real address for every kind of destination", async () => {
    const links = await render(`agent://${AGENT_ID}`, "/issues/ACME-1", "https://example.com/a", "mailto:a@example.com", "#goals", "javascript:alert(1)");
    expect(links.map((link) => link.getAttribute("href"))).toEqual([
      `/ACME/agents/${AGENT_ID}`, "/ACME/issues/ACME-1", "https://example.com/a", "mailto:a@example.com", "#goals", null,
    ]);
  });

  it("opens in the app on a click and leaves a new-tab click to the browser", async () => {
    const [link] = await render("/issues/ACME-1");
    const click = (init: MouseEventInit) => {
      const event = new MouseEvent("click", { bubbles: true, cancelable: true, ...init });
      let isPrevented = false;
      container.addEventListener("click", (native) => { isPrevented = native.defaultPrevented; native.preventDefault(); }, { once: true });
      act(() => { link!.dispatchEvent(event); });
      return isPrevented;
    };
    expect(click({ metaKey: true })).toBe(false);
    expect(navigate).not.toHaveBeenCalled();
    expect(click({})).toBe(true);
    expect(navigate).toHaveBeenCalledWith("/issues/ACME-1");
  });
});
