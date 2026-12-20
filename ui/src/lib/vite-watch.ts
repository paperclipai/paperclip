import type { Plugin } from "vite";

const TEST_DIRECTORY_NAMES = new Set([
  "__tests__",
  "_tests",
  "test",
  "tests",
]);

const TEST_FILE_BASENAME_RE = /\.(test|spec)\.[^/]+$/i;
const DISABLED_ENV_VALUES = new Set(["", "0", "false", "no", "off"]);

type WatchEnv = Readonly<Record<string, string | undefined>>;

function envFlagEnabled(value: string | undefined): boolean {
  return value !== undefined && !DISABLED_ENV_VALUES.has(value.trim().toLowerCase());
}

export function shouldIgnoreUiDevWatchPath(watchedPath: string): boolean {
  const normalizedPath = String(watchedPath).replaceAll("\\", "/");
  if (normalizedPath.length === 0) return false;

  const segments = normalizedPath.split("/");
  const basename = segments.at(-1) ?? normalizedPath;

  return segments.some((segment) => TEST_DIRECTORY_NAMES.has(segment))
    || TEST_FILE_BASENAME_RE.test(basename);
}

export function shouldUseUiDevPolling(
  currentWorkingDirectory: string,
  env: WatchEnv = process.env,
): boolean {
  if (currentWorkingDirectory.startsWith("/mnt/")) return true;
  return envFlagEnabled(env.PAPERCLIP_UI_USE_POLLING);
}

export function createUiDevWatchOptions(
  currentWorkingDirectory: string,
  env: WatchEnv = process.env,
) {
  return {
    ignored: shouldIgnoreUiDevWatchPath,
    ...(shouldUseUiDevPolling(currentWorkingDirectory, env)
      ? { usePolling: true, interval: 1000 }
      : {}),
  };
}

export function formatUiDevWatchErrorHint(error: unknown): string | null {
  const errorLike = typeof error === "object" && error !== null
    ? error as { code?: unknown; syscall?: unknown; message?: unknown }
    : {};
  const code = String(errorLike.code ?? "");
  const syscall = String(errorLike.syscall ?? "");
  const message = error instanceof Error
    ? error.message
    : String(errorLike.message ?? error ?? "");
  const isEnospc = code === "ENOSPC" || /\bENOSPC\b/.test(message);
  const isWatcherLimit = syscall === "watch"
    || /inotify|file watchers|,\s*watch\b/i.test(message);
  if (!isEnospc || !isWatcherLimit) return null;

  return [
    "Paperclip UI file watcher hit the Linux inotify limit (ENOSPC).",
    "Raise the host limit (recommended):",
    "  sudo sysctl -w fs.inotify.max_user_watches=524288",
    "  sudo sysctl -w fs.inotify.max_user_instances=512",
    "Persist in /etc/sysctl.d/99-paperclip-inotify.conf, then run `sudo sysctl --system`.",
    "Or retry with polling: PAPERCLIP_UI_USE_POLLING=1 pnpm dev",
  ].join("\n");
}

export function uiWatchErrorHintPlugin(): Plugin {
  return {
    name: "paperclip-ui-watch-error-hint",
    configureServer(server) {
      let warned = false;
      server.watcher.on("error", (error) => {
        const hint = formatUiDevWatchErrorHint(error);
        if (hint && !warned) {
          warned = true;
          server.config.logger.warn(hint);
        }
      });
    },
  };
}
