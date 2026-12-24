import { useMemo, useState } from "react";
import { Link, useSearchParams } from "react-router";
import { useInfiniteQuery, useQuery } from "@tanstack/react-query";
import { ChevronDown, ScrollText, X } from "lucide-react";
import { Empty } from "../components/Empty";
import { TableSkeleton } from "../components/Skeleton";
import { Alert } from "../components/ui/alert";
import { Button } from "../components/ui/button";
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectLabel,
  SelectTrigger,
  SelectValue,
} from "../components/ui/select";
import type { AuditEntry } from "../gen/podium/v1/audit_pb";
import {
  AUDIT_CATEGORIES,
  actorLabel,
  auditCategory,
  byDay,
  describeAudit,
  detailRows,
  isMachine,
  type AuditNames,
} from "../lib/audit";
import { audit, errorMessage, users } from "../lib/client";
import { absolute, toDate } from "../lib/format";
import { serviceAccountsKey } from "../lib/serviceAccounts";
import { cn } from "../lib/utils";

const PAGE = 50;
const ANYBODY = "__anybody";

/**
 * AuditLogPage is Organization settings → Audit log: every change somebody made to who may
 * do what, newest first, as sentences. Filters live in the address (?category, ?actor,
 * ?subject), so another screen can link to one thing's history. Admins and owners only, as
 * the server's ListAuditLog is.
 */
export function AuditLogPage() {
  const [params, setParams] = useSearchParams();
  const category = auditCategory(params.get("category"));
  const actor = params.get("actor") ?? "";
  const subject = params.get("subject") ?? "";
  const filtered = category.id !== "all" || actor !== "" || subject !== "";

  const set = (key: string, value: string) =>
    setParams(
      (p) => {
        const next = new URLSearchParams(p);
        if (value) next.set(key, value);
        else next.delete(key);
        return next;
      },
      { replace: true },
    );

  const people = useQuery({ queryKey: ["users"], queryFn: () => users.listUsers({}) });
  const accounts = useQuery({ queryKey: serviceAccountsKey, queryFn: () => users.listServiceAccounts({}) });
  const roles = useQuery({ queryKey: ["roles"], queryFn: () => users.listRoles({}) });

  const names = useMemo<AuditNames>(() => {
    const person = new Map((people.data?.users ?? []).map((u) => [u.login, u.displayName || u.login]));
    const role = new Map((roles.data?.roles ?? []).map((r) => [r.id, r.name]));
    return { person: (login) => person.get(login) ?? login, role: (id) => role.get(id) };
  }, [people.data, roles.data]);

  const log = useInfiniteQuery({
    queryKey: ["audit-log", category.id, actor, subject],
    queryFn: ({ pageParam }) =>
      audit.listAuditLog({
        actionPrefixes: category.prefixes,
        actor,
        subject,
        beforeId: pageParam,
        limit: PAGE,
      }),
    initialPageParam: 0n,
    getNextPageParam: (last) => (last.more ? last.entries[last.entries.length - 1]?.id : undefined),
  });
  const entries = useMemo(() => log.data?.pages.flatMap((p) => p.entries) ?? [], [log.data]);
  const days = useMemo(() => byDay(entries), [entries]);

  return (
    <div>
      <div className="flex flex-wrap items-center gap-3 p-4">
        <Select value={category.id} onValueChange={(v) => set("category", v === "all" ? "" : v)}>
          <SelectTrigger className="w-full sm:w-56" aria-label="Show changes to">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {AUDIT_CATEGORIES.map((c) => (
              <SelectItem key={c.id} value={c.id}>
                {c.label}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        <Select value={actor || ANYBODY} onValueChange={(v) => set("actor", v === ANYBODY ? "" : v)}>
          <SelectTrigger className="w-full sm:w-56" aria-label="Show changes by">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value={ANYBODY}>By anybody</SelectItem>
            {actor && !knownActor(actor, people.data?.users, accounts.data?.accounts) ? (
              <SelectItem value={actor}>By {actorLabel(actor, names)}</SelectItem>
            ) : null}
            {(people.data?.users.length ?? 0) > 0 ? (
              <SelectGroup>
                <SelectLabel>People</SelectLabel>
                {people.data?.users.map((u) => (
                  <SelectItem key={u.login} value={u.login}>
                    By {u.displayName || u.login}
                  </SelectItem>
                ))}
              </SelectGroup>
            ) : null}
            {(accounts.data?.accounts.length ?? 0) > 0 ? (
              <SelectGroup>
                <SelectLabel>Service accounts</SelectLabel>
                {accounts.data?.accounts.map((a) => (
                  <SelectItem key={a.login} value={a.login}>
                    By {a.name}
                  </SelectItem>
                ))}
              </SelectGroup>
            ) : null}
          </SelectContent>
        </Select>
        {subject ? (
          <span className="inline-flex min-h-9 max-w-full items-center gap-1 rounded-sm border border-border bg-raised pr-1 pl-3 text-sm">
            <span className="truncate">
              About <span className="font-semibold">{subjectLabel(subject, names)}</span>
            </span>
            <button
              type="button"
              aria-label="Stop filtering by what it was about"
              className="grid size-7 shrink-0 place-items-center rounded-sm text-muted hover:bg-sunken hover:text-fg"
              onClick={() => set("subject", "")}
            >
              <X className="size-4" />
            </button>
          </span>
        ) : null}
        {filtered ? (
          <button
            type="button"
            className="text-sm font-semibold text-accent hover:text-accent-hover sm:ml-auto"
            onClick={() => setParams({}, { replace: true })}
          >
            Clear filters
          </button>
        ) : null}
      </div>
      {category.hint ? <p className="-mt-1 px-4 pb-3 text-sm text-soft">{category.hint}</p> : null}

      {log.isPending ? (
        <TableSkeleton cols={3} />
      ) : log.isError && entries.length === 0 ? (
        <div className="border-t border-border p-4">
          <Alert variant="destructive" title="Could not read the audit log">
            {errorMessage(log.error)}
          </Alert>
        </div>
      ) : entries.length === 0 ? (
        <div className="border-t border-border">
          {filtered ? (
            <Empty
              icon={ScrollText}
              title="Nothing matches"
              hint="No change recorded fits these filters."
              action={
                <Button variant="outline" onClick={() => setParams({}, { replace: true })}>
                  Clear filters
                </Button>
              }
            />
          ) : (
            <Empty
              icon={ScrollText}
              title="Nothing recorded yet"
              hint="A row appears here the first time somebody changes a role, a playbook's access, a service account, a secret or who a chat is shared with."
            />
          )}
        </div>
      ) : (
        <div>
          {days.map((day) => (
            <section key={day.key} aria-label={day.label}>
              <h3 className="border-t border-border bg-sunken/60 px-4 py-2 text-xs font-[750] tracking-[0.08em] text-muted uppercase">
                {day.label}
              </h3>
              <ul className="divide-y divide-hairline border-t border-hairline">
                {day.entries.map((e) => (
                  <AuditRow
                    key={String(e.id)}
                    entry={e}
                    names={names}
                    onActor={(a) => set("actor", a)}
                    onSubject={(s) => set("subject", s)}
                  />
                ))}
              </ul>
            </section>
          ))}
          <div className="flex items-center justify-between gap-3 border-t border-border px-4 py-3">
            <p className="text-sm text-soft">
              {entries.length} {entries.length === 1 ? "change" : "changes"}
              {log.hasNextPage ? " so far" : ""}
            </p>
            {log.hasNextPage ? (
              <Button variant="outline" onClick={() => void log.fetchNextPage()} disabled={log.isFetchingNextPage}>
                {log.isFetchingNextPage ? "Loading…" : "Load older"}
              </Button>
            ) : (
              <p className="text-sm text-muted">That's the oldest.</p>
            )}
          </div>
          {log.isFetchNextPageError ? (
            <div className="px-4 pb-4">
              <Alert variant="destructive" title="Could not load older changes">
                {errorMessage(log.error)}
              </Alert>
            </div>
          ) : null}
        </div>
      )}
    </div>
  );
}

function AuditRow({
  entry,
  names,
  onActor,
  onSubject,
}: {
  entry: AuditEntry;
  names: AuditNames;
  onActor: (actor: string) => void;
  onSubject: (subject: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const line = describeAudit(entry, names);
  const details = detailRows(entry.detailsJson);
  const at = toDate(entry.at);
  const id = `audit-${String(entry.id)}`;
  return (
    <li>
      <div className="grid grid-cols-[auto_1fr_auto] items-start gap-x-3 gap-y-1 px-4 py-2.5 sm:grid-cols-[4.5rem_11rem_1fr_auto]">
        <time
          dateTime={at?.toISOString()}
          title={absolute(entry.at)}
          className="pt-0.5 text-sm text-muted tabular-nums"
        >
          {at ? at.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }) : "-"}
        </time>
        <span className="truncate pt-0.5 text-sm font-semibold" title={entry.actor || undefined}>
          {actorLabel(entry.actor, names)}
        </span>
        <p className="col-span-3 text-sm leading-relaxed [overflow-wrap:anywhere] sm:col-span-1 sm:pt-0.5">
          {line.what}
          {line.link ? (
            <>
              {" "}
              <Link to={line.link.to} className="whitespace-nowrap text-accent hover:text-accent-hover">
                {line.link.label}
              </Link>
            </>
          ) : null}
        </p>
        <button
          type="button"
          aria-expanded={open}
          aria-controls={id}
          aria-label={open ? "Hide details" : "Show details"}
          onClick={() => setOpen((o) => !o)}
          className="col-start-3 row-start-1 grid size-7 place-items-center rounded-sm text-muted hover:bg-sunken hover:text-fg sm:col-start-4"
        >
          <ChevronDown className={cn("size-4 transition-transform", open && "rotate-180")} />
        </button>
      </div>
      {open ? (
        <div id={id} className="px-4 pb-4 sm:pl-[calc(4.5rem+11rem+2.5rem)]">
          <dl className="grid grid-cols-[minmax(6rem,auto)_1fr] gap-x-4 gap-y-1 rounded-sm border border-hairline bg-sunken/40 px-3 py-2 text-sm">
            <dt className="text-muted">When</dt>
            <dd>{absolute(entry.at)}</dd>
            <dt className="text-muted">Action</dt>
            <dd className="font-mono text-xs leading-5">{entry.action}</dd>
            {entry.subject ? (
              <>
                <dt className="text-muted">About</dt>
                <dd className="[overflow-wrap:anywhere]">{entry.subject}</dd>
              </>
            ) : null}
            {details.map(([k, v]) => (
              <div key={k} className="contents">
                <dt className="text-muted first-letter:uppercase">{k}</dt>
                <dd className="[overflow-wrap:anywhere]">{v}</dd>
              </div>
            ))}
          </dl>
          <div className="mt-2 flex flex-wrap gap-x-4 gap-y-1 text-sm">
            {entry.subject ? (
              <button
                type="button"
                className="font-semibold text-accent hover:text-accent-hover"
                onClick={() => onSubject(entry.subject)}
              >
                Everything about {subjectLabel(entry.subject, names)}
              </button>
            ) : null}
            {!isMachine(entry.actor) ? (
              <button
                type="button"
                className="font-semibold text-accent hover:text-accent-hover"
                onClick={() => onActor(entry.actor)}
              >
                Everything by {actorLabel(entry.actor, names)}
              </button>
            ) : null}
          </div>
        </div>
      ) : null}
    </li>
  );
}

/** subjectLabel names a subject when the log can: a person, a service account or a role. */
function subjectLabel(subject: string, names: AuditNames): string {
  return names.role(subject) ?? (subject.includes("@") || subject.startsWith("service:") ? actorLabel(subject, names) : subject);
}

function knownActor(
  actor: string,
  people: { login: string }[] | undefined,
  accounts: { login: string }[] | undefined,
): boolean {
  return Boolean(people?.some((u) => u.login === actor) || accounts?.some((a) => a.login === actor));
}
