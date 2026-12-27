import { useId, useState } from "react";
import { Bot, Plus, Search, User } from "lucide-react";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Popover, PopoverContent, PopoverTrigger } from "../ui/popover";

/** Holder is somebody who can hold a role: a person, or a service account. */
export type Holder = { login: string; name: string; kind: "person" | "service"; detail?: string };

/**
 * HolderPicker adds people and service accounts to a role, searched by name or login, so it
 * stays usable with hundreds of people. Picking one adds it and keeps the list open for the next.
 */
export function HolderPicker({
  candidates,
  onPick,
  label,
  disabled,
}: {
  candidates: Holder[];
  onPick: (holder: Holder) => void;
  /** label names what is being added to: "Add people to Ops". */
  label: string;
  disabled?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const uid = useId();
  const q = query.trim().toLowerCase();
  const matches = candidates
    .filter((c) => !q || `${c.name} ${c.login} ${c.detail ?? ""}`.toLowerCase().includes(q))
    .sort((a, b) => a.name.localeCompare(b.name));
  const people = matches.filter((m) => m.kind === "person");
  const services = matches.filter((m) => m.kind === "service");

  const group = (title: string, rows: Holder[]) =>
    rows.length === 0 ? null : (
      <div role="group" aria-label={title}>
        <div className="px-3 pt-2 pb-1 text-2xs font-bold tracking-[0.08em] text-faint uppercase">{title}</div>
        <ul className="m-0 list-none p-0">
          {rows.map((c) => (
            <li key={c.login}>
              <button
                type="button"
                className="flex w-full items-center gap-2.5 rounded-sm px-3 py-2 text-left hover:bg-raised focus-visible:bg-raised focus-visible:outline-none"
                onClick={() => onPick(c)}
              >
                {c.kind === "service" ? (
                  <Bot aria-hidden className="size-4 shrink-0 text-muted" />
                ) : (
                  <User aria-hidden className="size-4 shrink-0 text-muted" />
                )}
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-sm text-fg">{c.name}</span>
                  <span className="block truncate text-xs text-muted">{c.detail ?? c.login}</span>
                </span>
              </button>
            </li>
          ))}
        </ul>
      </div>
    );

  return (
    <Popover
      open={open}
      onOpenChange={(o) => {
        setOpen(o);
        if (!o) setQuery("");
      }}
    >
      <PopoverTrigger asChild>
        <Button variant="outline" disabled={disabled || candidates.length === 0} aria-label={label}>
          <Plus />
          Add people
        </Button>
      </PopoverTrigger>
      <PopoverContent align="end" className="w-80 p-0">
        <div className="relative border-b border-hairline p-2">
          <label htmlFor={`${uid}-q`} className="sr-only">
            Search people and service accounts
          </label>
          <Search aria-hidden className="pointer-events-none absolute top-1/2 left-4.5 size-4 -translate-y-1/2 text-muted" />
          <Input
            id={`${uid}-q`}
            autoFocus
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Search by name or email"
            className="pl-8"
          />
        </div>
        <div className="max-h-72 overflow-y-auto p-1">
          {group("People", people)}
          {group("Service accounts", services)}
          {matches.length === 0 ? (
            <p className="px-3 py-4 text-sm text-muted">{q ? `Nobody matches “${query.trim()}”.` : "Everybody holds it already."}</p>
          ) : null}
        </div>
      </PopoverContent>
    </Popover>
  );
}
