// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, expect, it, vi } from "vitest";
import { ApiError } from "@/api/client";
import { filesystemApi } from "@/api/filesystem";
import { FolderPickerDialog } from "./FolderPickerDialog";

vi.mock("@/api/filesystem", () => ({ filesystemApi: { listDirectories: vi.fn() } }));
(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
afterEach(() => vi.clearAllMocks());

const listing = (path: string, parent: string | null, names: string[], extra: object = {}) => ({
  path,
  parent,
  home: "/home/me",
  entries: names.map((name) => ({ name, path: `${path === "/" ? "" : path}/${name}` })),
  truncated: false,
  ...extra,
});

const pathError = (status: number, code: string) =>
  new ApiError("Folder not found", status, { error: "Folder not found", details: { code } });

async function settle() {
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
}

async function mount(props: { initialPath?: string; onSelect?: (path: string) => void; onUnavailable?: () => void; onOpenChange?: (open: boolean) => void }) {
  const client = new QueryClient();
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () => root.render(
    <QueryClientProvider client={client}>
      <FolderPickerDialog open onOpenChange={props.onOpenChange ?? vi.fn()} initialPath={props.initialPath}
        onSelect={props.onSelect ?? vi.fn()} onUnavailable={props.onUnavailable ?? vi.fn()} />
    </QueryClientProvider>,
  ));
  await settle();
  return async () => { await act(async () => root.unmount()); container.remove(); client.clear(); };
}

const button = (name: string) => document.querySelector<HTMLButtonElement>(`button[aria-label="${name}"]`) ?? [...document.querySelectorAll("button")].find((candidate) => candidate.textContent === name)!;

it("starts at the home folder, opens subfolders, goes up and selects the current folder", async () => {
  vi.mocked(filesystemApi.listDirectories).mockImplementation(async (path) => {
    if (path === "/home/me/work") return listing("/home/me/work", "/home/me", ["site"]);
    return listing("/home/me", "/home", ["work", "docs"]);
  });
  const onSelect = vi.fn();
  const onOpenChange = vi.fn();
  const unmount = await mount({ onSelect, onOpenChange });
  try {
    expect(filesystemApi.listDirectories).toHaveBeenCalledWith(null, false);
    expect([...document.querySelectorAll('ul[aria-label="Subfolders"] button')].map((item) => item.textContent)).toEqual(["work", "docs"]);
    expect(document.querySelector('nav[aria-label="Current folder path"] [aria-current="page"]')?.textContent).toBe("me");

    await act(async () => button("work").click());
    await settle();
    expect(document.querySelector<HTMLInputElement>('input[aria-label="Folder path"]')!.value).toBe("/home/me/work");

    await act(async () => button("Go to the parent folder").click());
    await settle();
    expect(document.querySelector<HTMLInputElement>('input[aria-label="Folder path"]')!.value).toBe("/home/me");

    await act(async () => button("work").click());
    await settle();
    await act(async () => button("Select this folder").click());
    expect(onSelect).toHaveBeenCalledWith("/home/me/work");
    expect(onOpenChange).toHaveBeenCalledWith(false);
  } finally { await unmount(); }
});

it("disables Up at the filesystem root", async () => {
  vi.mocked(filesystemApi.listDirectories).mockResolvedValue(listing("/", null, ["usr"]));
  const unmount = await mount({ initialPath: "/" });
  try {
    expect(button("Go to the parent folder").disabled).toBe(true);
  } finally { await unmount(); }
});

it("opens the typed path on Enter and asks for hidden folders when the toggle is on", async () => {
  vi.mocked(filesystemApi.listDirectories).mockImplementation(async (path, showHidden) =>
    listing(path ?? "/home/me", "/home", showHidden ? [".config", "docs"] : ["docs"]));
  const unmount = await mount({});
  try {
    const input = document.querySelector<HTMLInputElement>('input[aria-label="Folder path"]')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "/srv/projects");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => { input.form!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })); });
    await settle();
    expect(filesystemApi.listDirectories).toHaveBeenLastCalledWith("/srv/projects", false);

    await act(async () => document.querySelector<HTMLInputElement>('input[type="checkbox"]')!.click());
    await settle();
    expect(filesystemApi.listDirectories).toHaveBeenLastCalledWith("/srv/projects", true);
    expect([...document.querySelectorAll('ul[aria-label="Subfolders"] button')].map((item) => item.textContent)).toEqual([".config", "docs"]);
  } finally { await unmount(); }
});

it("falls back to the home folder when the starting path is not a folder", async () => {
  vi.mocked(filesystemApi.listDirectories).mockImplementation(async (path) => {
    if (path === "/missing") throw pathError(404, "folder_not_found");
    return listing("/home/me", "/home", ["docs"]);
  });
  const unmount = await mount({ initialPath: "/missing" });
  try {
    await settle();
    expect(document.querySelector('[role="alert"]')).toBeNull();
    expect(document.querySelector<HTMLInputElement>('input[aria-label="Folder path"]')!.value).toBe("/home/me");
  } finally { await unmount(); }
});

it("shows an error for a typed path that cannot be opened", async () => {
  vi.mocked(filesystemApi.listDirectories).mockImplementation(async (path) => {
    if (path === "/nope") throw pathError(404, "folder_not_found");
    return listing("/home/me", "/home", ["docs"]);
  });
  const unmount = await mount({});
  try {
    const input = document.querySelector<HTMLInputElement>('input[aria-label="Folder path"]')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "/nope");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => { input.form!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })); });
    await settle();
    expect(document.querySelector('[role="alert"]')?.textContent).toContain("Folder not found");
  } finally { await unmount(); }
});

it("closes and reports unavailable when the server refuses browsing", async () => {
  vi.mocked(filesystemApi.listDirectories).mockRejectedValue(
    new ApiError("User access required", 403, { error: "User access required" }),
  );
  const onUnavailable = vi.fn();
  const onOpenChange = vi.fn();
  const unmount = await mount({ onUnavailable, onOpenChange });
  try {
    expect(onUnavailable).toHaveBeenCalledOnce();
    expect(onOpenChange).toHaveBeenCalledWith(false);
  } finally { await unmount(); }
});
