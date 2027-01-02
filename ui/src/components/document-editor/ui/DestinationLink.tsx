import type { ComponentProps } from "react";
import { useDocumentEditorEnvironment } from "../document-editor-context";

export function DestinationLink({ destination, ...props }: Omit<ComponentProps<"a">, "href" | "onClick"> & { destination: string }) {
  const { openHref, resolveHref } = useDocumentEditorEnvironment();
  return (
    <a
      {...props}
      href={resolveHref(destination) ?? undefined}
      onClick={(event) => {
        event.stopPropagation();
        if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
        event.preventDefault();
        openHref(destination);
      }}
    />
  );
}
