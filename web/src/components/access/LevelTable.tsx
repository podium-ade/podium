import type { ReactNode } from "react";
import { LEVEL_COLUMN } from "../../lib/permissions";
import { cn } from "../../lib/utils";

/**
 * LevelTable is a list with a level per row: what the row is on the left, its LevelToggle in
 * LEVEL_COLUMN on the right. On a phone each toggle goes under its text and fills the row.
 */
export function LevelTable({
  caption,
  head,
  children,
}: {
  caption: string;
  head: ReactNode;
  children: ReactNode;
}) {
  return (
    <div className="overflow-hidden rounded-md border border-border" role="group" aria-label={caption}>
      <div className="flex items-center gap-4 border-b border-border bg-raised px-4 py-2.5 text-xs font-bold tracking-[0.08em] text-muted uppercase">
        <span className="min-w-0 flex-1">{head}</span>
        <span className={cn(LEVEL_COLUMN, "hidden sm:block")}>Access</span>
      </div>
      <ul className="m-0 list-none p-0">{children}</ul>
    </div>
  );
}

export function LevelRow({ children, toggle }: { children: ReactNode; toggle: ReactNode }) {
  return (
    <li className="flex flex-col gap-3 border-b border-hairline px-4 py-3 last:border-b-0 sm:flex-row sm:items-center sm:gap-4">
      <div className="min-w-0 flex-1">{children}</div>
      <div className={LEVEL_COLUMN}>{toggle}</div>
    </li>
  );
}

