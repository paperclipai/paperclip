export type WorkModePeriodKeyEvent = {
  code?: string;
  ctrlKey?: boolean;
  key?: string;
  metaKey?: boolean;
};
export function isWorkModePeriodShortcut(e: WorkModePeriodKeyEvent): boolean {
  const key = e.key ?? "";
  const isPeriod = key === "." || (e.code === "Period" && [...key].length !== 1);
  return Boolean((e.metaKey || e.ctrlKey) && isPeriod);
}
