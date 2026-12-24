import { useId, useState } from "react";
import { Check, Plus, X } from "lucide-react";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { cn } from "../../lib/utils";

/**
 * NamePicker chooses names out of a registry (skills, MCP servers) by clicking them, instead of
 * typing them one per line. A name the registry doesn't have can still be added by hand, since
 * a playbook file has to load on a machine without the registry, and the editor warns about it.
 */
export function NamePicker({
  label,
  noun,
  names,
  disabledNames,
  selected,
  onChange,
  placeholder,
}: {
  /** label names the group: "MCP servers". */
  label: string;
  /** noun is one of them, for the add field: "MCP server". */
  noun: string;
  /** names is what the registry has, in the order to show. */
  names: string[];
  disabledNames?: Set<string>;
  selected: string[];
  onChange: (next: string[]) => void;
  /** placeholder is an example name, shown while the registry has none to click. */
  placeholder: string;
}) {
  const uid = useId();
  const [typed, setTyped] = useState("");
  const chosen = new Set(selected);
  const unlisted = selected.filter((n) => !names.includes(n));
  const toggle = (n: string) => onChange(chosen.has(n) ? selected.filter((x) => x !== n) : [...selected, n]);
  const add = () => {
    const more = typed
      .split(/[\s,]+/)
      .map((s) => s.trim())
      .filter((s) => s !== "" && !chosen.has(s));
    if (more.length > 0) onChange([...selected, ...new Set(more)]);
    setTyped("");
  };

  return (
    <div className="flex flex-col gap-2.5">
      {names.length > 0 || unlisted.length > 0 ? (
        <div role="group" aria-label={label} className="flex flex-wrap gap-2">
          {names.map((n) => {
            const on = chosen.has(n);
            const off = disabledNames?.has(n) ?? false;
            return (
              <button
                key={n}
                type="button"
                aria-pressed={on}
                onClick={() => toggle(n)}
                className={cn(
                  "inline-flex min-h-8 items-center gap-1.5 rounded-sm border px-2.5 font-mono text-xs transition-colors duration-150",
                  on ? "border-accent bg-accent text-accent-ink" : "border-border bg-panel text-fg hover:border-accent",
                )}
              >
                {on ? <Check aria-hidden className="size-3.5" /> : null}
                {n}
                {off ? <span className={cn("font-sans", on ? "opacity-80" : "text-muted")}>· off</span> : null}
              </button>
            );
          })}
          {unlisted.map((n) => (
            <span
              key={n}
              className="inline-flex min-h-8 items-center gap-1 rounded-sm border border-dashed border-warn bg-warn-bg pr-1 pl-2.5 font-mono text-xs text-fg"
            >
              {n}
              <Button variant="ghost" size="icon-xs" aria-label={`Remove ${n}`} onClick={() => toggle(n)}>
                <X />
              </Button>
            </span>
          ))}
        </div>
      ) : null}
      <div className="flex max-w-md gap-2">
        <label htmlFor={`${uid}-add`} className="sr-only">
          Add {noun} by name
        </label>
        <Input
          id={`${uid}-add`}
          value={typed}
          onChange={(e) => setTyped(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") {
              e.preventDefault();
              add();
            }
          }}
          spellCheck={false}
          placeholder={names.length > 0 ? "Or type a name not listed" : placeholder}
          className="h-8 font-mono text-xs"
        />
        <Button type="button" variant="outline" size="sm" onClick={add} disabled={typed.trim() === ""}>
          <Plus /> Add
        </Button>
      </div>
    </div>
  );
}
