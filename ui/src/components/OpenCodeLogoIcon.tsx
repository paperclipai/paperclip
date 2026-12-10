import { appPath } from "@/lib/deployment-base-path";
import { cn } from "../lib/utils";

interface OpenCodeLogoIconProps {
  className?: string;
}

export function OpenCodeLogoIcon({ className }: OpenCodeLogoIconProps) {
  return (
    <>
      <img
        src={appPath("/brands/opencode-logo-light-square.svg")}
        alt="OpenCode"
        className={cn("dark:hidden", className)}
      />
      <img
        src={appPath("/brands/opencode-logo-dark-square.svg")}
        alt="OpenCode"
        className={cn("hidden dark:block", className)}
      />
    </>
  );
}
