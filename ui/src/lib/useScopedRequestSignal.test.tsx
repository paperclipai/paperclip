// @vitest-environment jsdom
import { act, StrictMode, useEffect } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { useScopedRequestSignal } from "./useScopedRequestSignal";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

async function flush() {
  for (let i = 0; i < 3; i += 1) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }
}

describe("useScopedRequestSignal", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
  });

  it("keeps an in-flight signal alive across StrictMode remount and aborts on real unmount", async () => {
    let getSignal!: (slot: string) => AbortSignal;
    let firstSignal: AbortSignal | null = null;

    function Probe({ requestKey }: { requestKey: string }) {
      const nextSignal = useScopedRequestSignal(requestKey);
      getSignal = nextSignal;
      useEffect(() => {
        if (!firstSignal) {
          firstSignal = nextSignal("detail");
        }
      }, [nextSignal]);
      return null;
    }

    act(() => {
      root.render(
        <StrictMode>
          <Probe requestKey="company-1:skill-1" />
        </StrictMode>,
      );
    });
    await flush();

    expect(firstSignal).not.toBeNull();
    expect(firstSignal!.aborted).toBe(false);
    expect(typeof getSignal).toBe("function");

    await act(async () => {
      root.unmount();
    });
    await flush();

    expect(firstSignal!.aborted).toBe(true);
  });

  it("aborts immediately when requestKey changes", async () => {
    let getSignal!: (slot: string) => AbortSignal;

    function Probe({ requestKey }: { requestKey: string }) {
      getSignal = useScopedRequestSignal(requestKey);
      return null;
    }

    act(() => {
      root.render(<Probe requestKey="company-1:skill-1" />);
    });
    const signalA = getSignal("detail");
    expect(signalA.aborted).toBe(false);

    act(() => {
      root.render(<Probe requestKey="company-1:skill-2" />);
    });
    expect(signalA.aborted).toBe(true);

    const signalB = getSignal("detail");
    expect(signalB.aborted).toBe(false);
  });

  it("aborts the superseded signal when the same slot is replaced by a refetch", async () => {
    let getSignal!: (slot: string) => AbortSignal;

    function Probe({ requestKey }: { requestKey: string }) {
      getSignal = useScopedRequestSignal(requestKey);
      return null;
    }

    act(() => {
      root.render(<Probe requestKey="company-1:skill-1" />);
    });

    const staleSignal = getSignal("detail");
    expect(staleSignal.aborted).toBe(false);

    const freshSignal = getSignal("detail");
    expect(staleSignal.aborted).toBe(true);
    expect(freshSignal.aborted).toBe(false);
  });
});
