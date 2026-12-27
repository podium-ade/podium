import { ToggleGroup, ToggleGroupItem } from "../ui/toggle-group";
import { cn } from "../../lib/utils";

export type LevelOption = { value: string; label: string; disabled?: boolean };

/**
 * LevelToggle is one choice of level, in equal segments that fill their column. Every table of
 * levels (a role's areas, its playbooks, a playbook's roles) puts it in LEVEL_COLUMN, so the
 * segments fall in the same place on every row and every screen.
 */
export function LevelToggle({
  value,
  options,
  onChange,
  disabled,
  label,
  className,
}: {
  value: string;
  options: LevelOption[];
  onChange: (value: string) => void;
  disabled?: boolean;
  /** label names the toggle for a screen reader: "Tasks access". */
  label: string;
  className?: string;
}) {
  return (
    <ToggleGroup
      type="single"
      value={value}
      disabled={disabled}
      aria-label={label}
      onValueChange={(v) => v && onChange(v)}
      className={cn("grid w-full rounded-md", className)}
      style={{ gridTemplateColumns: `repeat(${options.length}, minmax(0, 1fr))` }}
    >
      {options.map((o) => (
        <ToggleGroupItem
          key={o.value}
          value={o.value}
          disabled={disabled || o.disabled}
          className="h-8 px-1.5 text-sm data-[state=on]:bg-accent data-[state=on]:text-accent-ink"
        >
          {o.label}
        </ToggleGroupItem>
      ))}
    </ToggleGroup>
  );
}
