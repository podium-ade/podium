import * as CheckboxPrimitive from "@radix-ui/react-checkbox";
import type { ComponentProps } from "react";
import { cn } from "@/lib/utils";

function Checkbox({ className, ...props }: ComponentProps<typeof CheckboxPrimitive.Root>) {
  return (
    <CheckboxPrimitive.Root
      data-slot="checkbox"
      className={cn(
        "peer relative size-4 shrink-0 rounded-[4px] border border-input bg-bg shadow-xs transition-colors duration-150",
        "hover:border-line-strong",
        "data-[state=checked]:border-accent data-[state=checked]:bg-accent data-[state=checked]:text-primary-foreground",
        "data-[state=indeterminate]:border-accent data-[state=indeterminate]:bg-accent data-[state=indeterminate]:text-primary-foreground",
        "outline-none focus-visible:ring-2 focus-visible:ring-ring/45 focus-visible:ring-offset-2 focus-visible:ring-offset-bg",
        "disabled:cursor-not-allowed disabled:opacity-50",
        className,
      )}
      {...props}
    >
      {/* Drawn on the box's own 16px grid and laid over the whole box, border included, so the
          mark is centred in what the eye sees rather than in a stock icon's padded frame. */}
      <CheckboxPrimitive.Indicator className="pointer-events-none absolute -inset-px text-current">
        <svg viewBox="0 0 16 16" className="size-full" fill="none" stroke="currentColor" strokeWidth={2} aria-hidden>
          {props.checked === "indeterminate" ? (
            <path d="M4.5 8h7" strokeLinecap="round" />
          ) : (
            <path d="M4.5 8.25 7 10.75l4.5-5.5" strokeLinecap="round" strokeLinejoin="round" />
          )}
        </svg>
      </CheckboxPrimitive.Indicator>
    </CheckboxPrimitive.Root>
  );
}

export { Checkbox };
