import { withBasePath } from "@/lib/base-path";
import { appBasePath } from "@/lib/base-path-boot";
import { cn } from "../lib/utils";

interface OpenCodeLogoIconProps {
  className?: string;
}

export function OpenCodeLogoIcon({ className }: OpenCodeLogoIconProps) {
  return (
    <>
      <img
        src={withBasePath("/brands/opencode-logo-light-square.svg", appBasePath)}
        alt="OpenCode"
        className={cn("dark:hidden", className)}
      />
      <img
        src={withBasePath("/brands/opencode-logo-dark-square.svg", appBasePath)}
        alt="OpenCode"
        className={cn("hidden dark:block", className)}
      />
    </>
  );
}
