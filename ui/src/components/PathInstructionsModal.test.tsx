// @vitest-environment jsdom
import { act, useState } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, expect, it, vi } from "vitest";
import { ApiError } from "@/api/client";
import { filesystemApi } from "@/api/filesystem";
import { ChoosePathButton } from "./PathInstructionsModal";

vi.mock("@/api/filesystem", () => ({ filesystemApi: { listDirectories: vi.fn() } }));
(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
afterEach(() => vi.clearAllMocks());

function Field({ withHandler = true }: { withHandler?: boolean }) {
  const [value, setValue] = useState("/start");
  return <>
    <input aria-label="Path" value={value} onChange={(event) => setValue(event.target.value)} />
    <ChoosePathButton value={value} onChange={withHandler ? setValue : undefined} />
  </>;
}

async function settle() {
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
}

async function mount(node: React.ReactNode) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () => root.render(<QueryClientProvider client={client}>{node}</QueryClientProvider>));
  return async () => { await act(async () => root.unmount()); container.remove(); client.clear(); };
}

const button = (text: string) => [...document.querySelectorAll("button")].find((candidate) => candidate.textContent === text)!;

it("fills the field with the folder picked in the browser, starting at the field value", async () => {
  vi.mocked(filesystemApi.listDirectories).mockImplementation(async (path) => ({
    path: path ?? "/home/me", parent: "/", home: "/home/me", truncated: false,
    entries: [{ name: "app", path: `${path ?? "/home/me"}/app` }],
  }));
  const unmount = await mount(<Field />);
  try {
    await act(async () => button("Choose").click());
    await settle();
    expect(filesystemApi.listDirectories).toHaveBeenCalledWith("/start", false, expect.anything());
    await act(async () => button("app").click());
    await settle();
    await act(async () => button("Select this folder").click());
    expect(document.querySelector<HTMLInputElement>('input[aria-label="Path"]')!.value).toBe("/start/app");
    expect(document.querySelector('[data-slot="dialog-content"]')).toBeNull();
  } finally { await unmount(); }
});

it("shows the how-to-get-a-path instructions when the server refuses browsing", async () => {
  vi.mocked(filesystemApi.listDirectories).mockRejectedValue(new ApiError("User access required", 403, { error: "User access required" }));
  const unmount = await mount(<Field />);
  try {
    await act(async () => button("Choose").click());
    await settle();
    await settle();
    expect(document.body.textContent).toContain("How to get a full path");
    expect(document.querySelector('input[aria-label="Folder path"]')).toBeNull();
  } finally { await unmount(); }
});

it("shows the instructions straight away for a field that holds a file", async () => {
  const unmount = await mount(<Field withHandler={false} />);
  try {
    await act(async () => button("Choose").click());
    expect(document.body.textContent).toContain("How to get a full path");
    expect(filesystemApi.listDirectories).not.toHaveBeenCalled();
  } finally { await unmount(); }
});
