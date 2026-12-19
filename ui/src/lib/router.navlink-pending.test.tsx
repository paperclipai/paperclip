// @vitest-environment jsdom

import * as React from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { Route, Routes } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BrowserRouter, NavLink } from "./router";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

vi.mock("@/context/CompanyContext", () => ({ useCompany: () => ({ selectedCompany: { issuePrefix: "PAP" } }) }));

describe("company NavLink during a route transition", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    window.history.replaceState(null, "", "/PAP/dashboard");
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
  });

  it("marks the tapped destination active before the next page has rendered", async () => {
    const NeverLoads = React.lazy(() => new Promise<{ default: React.ComponentType }>(() => {}));
    act(() => {
      root.render(
        <BrowserRouter onStalled={() => {}}>
          <nav>
            <NavLink to="/dashboard" className={({ isActive }) => (isActive ? "on" : "off")}>Home</NavLink>
            <NavLink to="/issues" className={({ isActive }) => (isActive ? "on" : "off")}>
              {({ isActive }) => <span data-active={String(isActive)}>Tasks</span>}
            </NavLink>
          </nav>
          <React.Suspense fallback={<div>LOADING</div>}>
            <Routes>
              <Route path="/:companyPrefix/dashboard" element={<div>DASHBOARD_PAGE</div>} />
              <Route path="/:companyPrefix/issues" element={<NeverLoads />} />
            </Routes>
          </React.Suspense>
        </BrowserRouter>,
      );
    });
    const [home, tasks] = Array.from(container.querySelectorAll("a"));
    expect(home!.className).toBe("on");
    expect(tasks!.className).toBe("off");

    await act(async () => tasks!.click());

    expect(window.location.pathname).toBe("/PAP/issues");
    expect(container.textContent).toContain("DASHBOARD_PAGE");
    expect(home!.className).toBe("off");
    expect(tasks!.className).toBe("on");
    expect(tasks!.querySelector("[data-active]")!.getAttribute("data-active")).toBe("true");
  });
});
