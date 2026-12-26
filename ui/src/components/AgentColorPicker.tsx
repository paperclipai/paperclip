import { useState } from "react";
import { AGENT_PALETTE_IDS, appearanceForPalette, type AgentPaletteId } from "@paperclipai/shared";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { cn } from "@/lib/utils";
import { AgentAvatar } from "./AgentAvatar";

interface AgentColorPickerProps {
  value: AgentPaletteId;
  onChange: (paletteId: AgentPaletteId) => void;
  children: React.ReactNode;
}

function paletteLabel(paletteId: AgentPaletteId) {
  const words = paletteId.replaceAll("-", " ");
  return words.charAt(0).toUpperCase() + words.slice(1);
}

export function AgentColorPicker({ value, onChange, children }: AgentColorPickerProps) {
  const [open, setOpen] = useState(false);

  const select = (paletteId: AgentPaletteId) => {
    if (paletteId !== value) onChange(paletteId);
    setOpen(false);
  };

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>{children}</PopoverTrigger>
      <PopoverContent className="w-72 p-3" align="start" aria-label="Agent color">
        <div className="grid grid-cols-6 pointer-coarse:grid-cols-5 justify-items-center gap-1">
          {AGENT_PALETTE_IDS.map((paletteId) => (
            <button
              key={paletteId}
              type="button"
              autoFocus={paletteId === value}
              aria-label={paletteLabel(paletteId)}
              aria-pressed={paletteId === value}
              title={paletteLabel(paletteId)}
              onClick={() => select(paletteId)}
              className={cn(
                "flex size-10 pointer-coarse:size-11 cursor-pointer items-center justify-center rounded-md transition-colors hover:bg-accent",
                paletteId === value && "bg-selected ring-1 ring-ring",
              )}
            >
              <AgentAvatar appearance={appearanceForPalette(paletteId)} size={32} />
            </button>
          ))}
        </div>
      </PopoverContent>
    </Popover>
  );
}
