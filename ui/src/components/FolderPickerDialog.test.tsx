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

async function mount(props: { initialPath?: string; onSelect?: (path: string) => void; onUnavailable?: () => void; onOpenChange?: (open: boolean) => void; onClient?: (client: QueryClient) => void }) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  props.onClient?.(client);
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
    expect(filesystemApi.listDirectories).toHaveBeenCalledWith(null, false, expect.anything());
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
    expect(filesystemApi.listDirectories).toHaveBeenLastCalledWith("/srv/projects", false, expect.anything());

    await act(async () => document.querySelector<HTMLInputElement>('input[type="checkbox"]')!.click());
    await settle();
    expect(filesystemApi.listDirectories).toHaveBeenLastCalledWith("/srv/projects", true, expect.anything());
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

it("does not submit a surrounding form when Enter opens a typed path", async () => {
  vi.mocked(filesystemApi.listDirectories).mockResolvedValue(listing("/home/me", "/home", ["docs"]));
  const onSubmit = vi.fn((event: { preventDefault: () => void }) => event.preventDefault());
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () => root.render(
    <QueryClientProvider client={client}>
      <form onSubmit={onSubmit}>
        <FolderPickerDialog open onOpenChange={vi.fn()} onSelect={vi.fn()} onUnavailable={vi.fn()} />
      </form>
    </QueryClientProvider>,
  ));
  await settle();
  try {
    const input = document.querySelector<HTMLInputElement>('input[aria-label="Folder path"]')!;
    await act(async () => { input.form!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })); });
    expect(onSubmit).not.toHaveBeenCalled();
  } finally { await act(async () => root.unmount()); container.remove(); client.clear(); }
});

it("disables selection while the next folder is loading", async () => {
  let release: (value: ReturnType<typeof listing>) => void = () => {};
  vi.mocked(filesystemApi.listDirectories).mockImplementation((path) => path === "/home/me/docs"
    ? new Promise((resolve) => { release = resolve as typeof release; })
    : Promise.resolve(listing("/home/me", "/home", ["docs"])));
  const onSelect = vi.fn();
  const unmount = await mount({ onSelect });
  try {
    await act(async () => button("docs").click());
    expect(button("Select this folder").disabled).toBe(true);
    await act(async () => release(listing("/home/me/docs", "/home/me", [])));
    await settle();
    expect(button("Select this folder").disabled).toBe(false);
  } finally { await unmount(); }
});

it("keeps the root of a Windows share in the breadcrumbs", async () => {
  vi.mocked(filesystemApi.listDirectories).mockImplementation(async (path) =>
    listing(path ?? "\\\\server\\share\\work", null, []));
  const unmount = await mount({ initialPath: "\\\\server\\share\\work" });
  try {
    const crumbs = [...document.querySelectorAll('nav[aria-label="Current folder path"] button')].map((item) => item.textContent);
    expect(crumbs).toEqual(["\\\\server\\share", "work"]);
    await act(async () => (document.querySelector('nav[aria-label="Current folder path"] button') as HTMLButtonElement).click());
    await settle();
    expect(filesystemApi.listDirectories).toHaveBeenLastCalledWith("\\\\server\\share", false, expect.anything());
  } finally { await unmount(); }
});

it("sends a folder name with a trailing space unchanged", async () => {
  vi.mocked(filesystemApi.listDirectories).mockImplementation(async (path) =>
    path === "/home/me/work " ? listing("/home/me/work ", "/home/me", []) : listing("/home/me", "/home", ["work "]));
  const unmount = await mount({});
  try {
    await act(async () => button("work ").click());
    await settle();
    expect(filesystemApi.listDirectories).toHaveBeenLastCalledWith("/home/me/work ", false, expect.anything());
  } finally { await unmount(); }
});

it("shows a full-size listing a page at a time", async () => {
  const names = Array.from({ length: 1000 }, (_, index) => `folder-${index}`);
  vi.mocked(filesystemApi.listDirectories).mockImplementation(async (_path, hidden) => listing("/big", "/", hidden ? [...names, ".hidden"] : names, { truncated: true }));
  const unmount = await mount({});
  try {
    expect(document.querySelectorAll('ul[aria-label="Subfolders"] li')).toHaveLength(100);
    expect(document.body.textContent).toContain("Only the first folders are shown");
    await act(async () => button("Show more folders").click());
    expect(document.querySelectorAll('ul[aria-label="Subfolders"] li')).toHaveLength(200);
    await act(async () => document.querySelector<HTMLInputElement>('input[type="checkbox"]')!.click());
    await settle();
    expect(document.querySelectorAll('ul[aria-label="Subfolders"] li')).toHaveLength(100);
    expect(filesystemApi.listDirectories).toHaveBeenCalledTimes(2);
    const pathInput = document.querySelector<HTMLInputElement>('input[aria-label="Folder path"]')!;
    for (const value of ["/b", "/bi", "/big/x"]) {
      await act(async () => {
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
        setter.call(pathInput, value);
        pathInput.dispatchEvent(new Event("input", { bubbles: true }));
      });
      expect(document.querySelectorAll('ul[aria-label="Subfolders"] li').length).toBeLessThanOrEqual(100);
    }
    expect(filesystemApi.listDirectories).toHaveBeenCalledTimes(2);
  } finally { await unmount(); }
});

it("passes an abort signal to the folder request", async () => {
  vi.mocked(filesystemApi.listDirectories).mockResolvedValue(listing("/home/me", "/home", []));
  const unmount = await mount({});
  try {
    expect(vi.mocked(filesystemApi.listDirectories).mock.calls[0]?.[2]?.signal).toBeInstanceOf(AbortSignal);
  } finally { await unmount(); }
});

it("shows an inline error for an unreadable folder without closing", async () => {
  vi.mocked(filesystemApi.listDirectories).mockImplementation(async (path) => {
    if (path === "/loop") throw pathError(422, "folder_unreadable");
    return listing("/home/me", "/home", ["docs"]);
  });
  const onUnavailable = vi.fn();
  const unmount = await mount({ onUnavailable });
  try {
    const input = document.querySelector<HTMLInputElement>('input[aria-label="Folder path"]')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "/loop");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => { input.form!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })); });
    await settle();
    expect(document.querySelector('[role="alert"]')).not.toBeNull();
    expect(onUnavailable).not.toHaveBeenCalled();
  } finally { await unmount(); }
});

it("keeps the picker open and the typed path when a background refresh fails", async () => {
  let calls = 0;
  vi.mocked(filesystemApi.listDirectories).mockImplementation(async () => {
    calls += 1;
    if (calls > 1) throw new ApiError("Server down", 500, { error: "Server down" });
    return listing("/home/me", "/home", ["docs"]);
  });
  const onUnavailable = vi.fn();
  let client!: QueryClient;
  const unmount = await mount({ onUnavailable, onClient: (created) => { client = created; } });
  try {
    const input = document.querySelector<HTMLInputElement>('input[aria-label="Folder path"]')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "/home/me/par");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => { await client.refetchQueries({ queryKey: ["filesystem", "directories"] }); });
    await settle();
    expect(onUnavailable).not.toHaveBeenCalled();
    expect(document.querySelector('ul[aria-label="Subfolders"]')).not.toBeNull();
    expect(document.querySelector<HTMLInputElement>('input[aria-label="Folder path"]')!.value).toBe("/home/me/par");
    expect(document.querySelector('[role="alert"]')?.textContent).toContain("Server down");
  } finally { await unmount(); }
});

it("falls back to the home folder when the starting path is rejected as invalid", async () => {
  vi.mocked(filesystemApi.listDirectories).mockImplementation(async (path) => {
    if (path) throw new ApiError("Validation error", 400, { error: "Validation error", details: [{ message: "too long" }] });
    return listing("/home/me", "/home", ["docs"]);
  });
  const onUnavailable = vi.fn();
  const unmount = await mount({ initialPath: "/x".repeat(3000), onUnavailable });
  try {
    await settle();
    expect(onUnavailable).not.toHaveBeenCalled();
    expect(document.querySelector<HTMLInputElement>('input[aria-label="Folder path"]')!.value).toBe("/home/me");
  } finally { await unmount(); }
});

it("keeps the picker open and shows the message when the server is busy", async () => {
  vi.mocked(filesystemApi.listDirectories).mockImplementation(async (path) => {
    if (path === "/slow") throw new ApiError("Too many folder reads are still running", 429, { error: "Too many folder reads are still running", details: { code: "folder_reads_busy" } });
    return listing("/home/me", "/home", ["docs"]);
  });
  const onUnavailable = vi.fn();
  const unmount = await mount({ onUnavailable });
  try {
    const input = document.querySelector<HTMLInputElement>('input[aria-label="Folder path"]')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "/slow");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => { input.form!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })); });
    await settle();
    expect(document.querySelector('[role="alert"]')?.textContent).toContain("Too many folder reads");
    expect(onUnavailable).not.toHaveBeenCalled();
  } finally { await unmount(); }
});

it("starts at a starting path that ends in a space exactly as given", async () => {
  vi.mocked(filesystemApi.listDirectories).mockResolvedValue(listing("/home/me/work ", "/home/me", []));
  const unmount = await mount({ initialPath: "/home/me/work " });
  try {
    expect(filesystemApi.listDirectories).toHaveBeenCalledWith("/home/me/work ", false, expect.anything());
  } finally { await unmount(); }
});
