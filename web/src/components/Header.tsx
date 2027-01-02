import {
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useRef,
  useState,
  type AnimationEvent,
  type KeyboardEvent as KeyboardEvent_,
  type MouseEvent,
  type ReactNode,
} from "react";
import { flushSync } from "react-dom";
import { ArrowLeft, ChevronDown, ChevronRight, LogOut, MessagesSquare, SlidersHorizontal, UserRound } from "lucide-react";
import { Link, useLocation, useNavigate } from "react-router";
import { cn } from "@/lib/utils";
import { can, canonicalRole, roleLabel } from "../lib/rbac";
import { IdentityKind } from "../gen/podium/v1/identity_pb";
import { useViewer, viewerLabel, type Viewer } from "../lib/identity";
import { useNotificationList } from "../hooks/useNotifications";
import { HOUSE_NAME, useBrand } from "../lib/brand";
import { Avatar } from "./Avatar";
import { PodiumMark } from "./PodiumMark";
import {
  groupOf,
  navGroupsFor,
  pageActive,
  pageMatches,
  type NavGroup,
  type NavPage,
} from "../lib/navigation";
import { CollapseIcon, NavIcon, SearchIcon } from "./NavIcon";
import { useShell } from "./shell";
import { SidebarChats } from "./SidebarChats";
import { ThemeToggle } from "./ThemeToggle";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "./ui/dropdown-menu";

const GROUPS_KEY = "podium-relay-nav-groups";

const WORK = "work";
type Panel = "work" | "setup";

/** panelOf is the panel a page sits on, or undefined for one that is on neither. */
function panelOf(pathname: string): Panel | undefined {
  const group = groupOf(pathname);
  if (!group) return undefined;
  return group === WORK ? "work" : "setup";
}

function readGroups(): Record<string, boolean> {
  try {
    const parsed: unknown = JSON.parse(localStorage.getItem(GROUPS_KEY) ?? "{}");
    return parsed && typeof parsed === "object" ? (parsed as Record<string, boolean>) : {};
  } catch {
    return {};
  }
}

function writeGroups(groups: Record<string, boolean>) {
  try {
    localStorage.setItem(GROUPS_KEY, JSON.stringify(groups));
  } catch {
    // The folder still opens or closes for this visit.
  }
}

/** The label with the first hit of the search underlined, as the design's `.nav-hit`. */
function Highlight({ text, query }: { text: string; query: string }) {
  const at = query ? text.toLowerCase().indexOf(query) : -1;
  if (at < 0) return text;
  return (
    <>
      {text.slice(0, at)}
      <mark className="bg-transparent font-bold text-inherit underline decoration-2 underline-offset-[3px]">
        {text.slice(at, at + query.length)}
      </mark>
      {text.slice(at + query.length)}
    </>
  );
}

function Item({
  page,
  query,
  onNavigate,
  collapsed,
  compact = false,
  count = 0,
  countLabel = "",
}: {
  page: NavPage;
  query: string;
  onNavigate: () => void;
  collapsed: boolean;
  /** compact is a page inside a headed group: a shorter row than the work pages. */
  compact?: boolean;
  /** count is what is waiting on the viewer behind this page; zero draws nothing. */
  count?: number;
  countLabel?: string;
}) {
  const { pathname } = useLocation();
  const isActive = pageActive(page, pathname);
  return (
    <Link
      to={page.to}
      data-nav-item=""
      aria-current={isActive ? "page" : undefined}
      aria-label={count > 0 ? `${page.label}, ${count} ${countLabel}` : page.label}
      title={page.label}
      onClick={onNavigate}
      className={cn(
        "relative flex min-h-11 items-center gap-3 rounded-md border border-transparent px-3 text-left text-base font-normal text-soft",
        "hover:border-border hover:bg-raised hover:text-fg",
        compact && !collapsed && "md:min-h-9",
        collapsed && "md:justify-center md:px-0",
        isActive && "border-line-strong bg-raised font-[720] text-fg hover:border-line-strong",
      )}
    >
      <NavIcon name={page.icon} />
      <span className={cn("min-w-0 flex-1 truncate", collapsed && "md:hidden")}>
        <Highlight text={page.label} query={query} />
      </span>
      {count > 0 ? (
        <span
          data-testid={`nav-count-${page.id}`}
          aria-hidden
          className={cn(
            "grid h-5 min-w-5 place-items-center rounded-sm bg-run-bg px-2 text-xs font-semibold text-run tabular-nums",
            // A collapsed sidebar has no room for a number beside the icon: it rides its corner.
            collapsed && "md:absolute md:top-1 md:right-0.5 md:h-4 md:min-w-4 md:px-1 md:text-2xs",
          )}
        >
          {count > 99 ? "99+" : count}
        </span>
      ) : null}
    </Link>
  );
}

/**
 * Folder is one sidebar group. Its open state is the operator's and persists; a search
 * opens every group that has a hit. A collapsed sidebar drops the headings and shows every
 * icon, with a rule between groups.
 */
function Folder({
  group,
  open,
  onToggle,
  collapsed,
  children,
}: {
  group: NavGroup;
  open: boolean;
  onToggle: () => void;
  collapsed: boolean;
  children: ReactNode;
}) {
  const id = `nav-group-${group.id}`;
  // A collapsed sidebar shows every icon, but the drawer on a narrow window is never
  // collapsed, so a closed group stays closed there.
  const shown = open || collapsed;
  // The group slides open by its grid row. It clips while it moves, then lets go once open
  // so a focus ring on its first or last link is not cut off.
  const [settled, setSettled] = useState(shown);
  if (!shown && settled) setSettled(false);
  return (
    <div
      data-nav-group={group.id}
      className={cn(
        "mt-2 first:mt-0",
        collapsed && "md:mt-2 md:border-t md:border-border md:pt-2 md:first:mt-0 md:first:border-t-0 md:first:pt-0",
      )}
    >
      <button
        type="button"
        aria-expanded={open}
        aria-controls={id}
        onClick={onToggle}
        className={cn(
          "flex min-h-11 w-full items-center justify-between gap-2 rounded-md border border-transparent px-3 text-left text-xs font-bold tracking-[0.08em] text-muted uppercase md:min-h-8",
          "group/folder hover:text-fg",
          collapsed && "md:hidden",
        )}
      >
        <span>{group.label}</span>
        <ChevronDown
          aria-hidden
          className={cn(
            "size-3.5 shrink-0 stroke-2 transition-[transform,opacity] duration-150 ease-out motion-reduce:transition-none",
            // An open group is a plain heading until it is pointed at; a closed one says so.
            open ? "md:opacity-0 md:group-hover/folder:opacity-100 md:group-focus-visible/folder:opacity-100" : "-rotate-90",
          )}
        />
      </button>
      <div
        id={id}
        role="group"
        aria-label={group.label}
        // Visibility rides the transition, so a closing group stays painted until it has
        // folded away and its links leave the tab order once it has.
        style={shown ? undefined : { visibility: "hidden" }}
        onTransitionEnd={(e) => {
          if (e.target === e.currentTarget && e.propertyName === "grid-template-rows" && shown) setSettled(true);
        }}
        className={cn(
          "grid transition-[grid-template-rows,visibility] duration-200 ease-out",
          shown ? "grid-rows-[1fr]" : "grid-rows-[0fr]",
          collapsed && !open && "max-md:hidden",
        )}
      >
        <div className={cn("flex min-h-0 flex-col gap-0.5", !settled && "overflow-hidden")}>{children}</div>
      </div>
    </div>
  );
}

const shortcutLabel =
  typeof navigator !== "undefined" && /Mac|iPhone|iPad/.test(navigator.platform || "") ? "⌘K" : "Ctrl K";

/**
 * Wordmark is the product's name beside its mark. Podium's own is set lowercase with an accent
 * dot; a renamed deployment ("Acme AI") is written as its admin typed it.
 */
function Wordmark({ collapsed, children }: { collapsed: boolean; children: ReactNode }) {
  const brand = useBrand();
  return (
    <div
      className={cn(
        "flex h-16 shrink-0 items-center gap-2.5 pr-2 pl-4",
        collapsed && "md:h-auto md:flex-col md:gap-2 md:px-0 md:pt-4 md:pb-2",
      )}
    >
      <PodiumMark className="size-7" />
      {brand === HOUSE_NAME ? (
        <span className={cn("min-w-0 flex-1 truncate text-[1.35rem] font-[760] tracking-[-0.04em] text-fg", collapsed && "md:hidden")}>
          podium<span className="text-accent">.</span>
        </span>
      ) : (
        <span
          className={cn("min-w-0 flex-1 truncate text-[1.2rem] font-[700] tracking-[-0.02em] text-fg", collapsed && "md:hidden")}
          title={brand}
        >
          {brand}
        </span>
      )}
      {children}
    </div>
  );
}

export function Header() {
  const who = useViewer();
  const { pathname } = useLocation();
  const navigate = useNavigate();
  const { navOpen, setNavOpen, collapsed, toggleCollapsed } = useShell();
  const [query, setQueryValue] = useState("");
  // Groups folded by hand during the current search. A search opens every group with a hit;
  // folding one of those is for this search only, so the remembered folds stay as they were.
  const [searchFolded, setSearchFolded] = useState<ReadonlySet<string>>(() => new Set());
  const setQuery = (value: string) => {
    setQueryValue(value);
    setSearchFolded(new Set());
  };
  const [groupsOpen, setGroupsOpen] = useState(readGroups);
  // The sidebar is two panels. Work is what the viewer came to do, with their chats under it;
  // Setup is everything that is configured once. It opens on the one the page belongs to.
  const [panel, setPanelValue] = useState<Panel>(() => panelOf(pathname) ?? "work");
  // The panels slide only once one has replaced the other: the first paint is not an entrance.
  const [moved, setMoved] = useState(false);
  const setPanel = (next: Panel) => {
    setPanelValue(next);
    setMoved(true);
  };
  const inputRef = useRef<HTMLInputElement>(null);
  const navRef = useRef<HTMLElement>(null);
  const setupRef = useRef<HTMLButtonElement>(null);
  const backRef = useRef<HTMLButtonElement>(null);
  // The button that swaps the panels goes with the one it was on: the keyboard moves to the one
  // that swaps them back.
  const swapPanel = (next: Panel) => {
    flushSync(() => setPanel(next));
    (next === "setup" ? backRef : setupRef).current?.focus();
  };
  // A slide that has played is over, or clearing a search or opening the drawer would replay it.
  const slid = (e: AnimationEvent<HTMLElement>) => {
    if (e.target === e.currentTarget) setMoved(false);
  };
  // Opening a search result clears the search, and the list moves under the pointer. The second
  // click of a double click is then on something else, and must not open it.
  const fromSearch = useRef(false);
  const onListClick = (e: MouseEvent<HTMLElement>) => {
    if (e.detail <= 1) fromSearch.current = q !== "" && (e.target as Element).closest("a") !== null;
    else if (fromSearch.current) {
      e.preventDefault();
      e.stopPropagation();
    }
  };

  // A navigation closes the drawer and opens the group that holds the new page. Adjusting
  // during render keeps both in the same pass as the route change, so neither lingers.
  const [seenPath, setSeenPath] = useState<string | null>(null);
  if (seenPath !== pathname) {
    setSeenPath(pathname);
    if (seenPath !== null && navOpen) setNavOpen(false);
    // A page says which panel it is on. One in neither (notifications, the account) leaves
    // the sidebar as it was.
    const next = panelOf(pathname);
    if (next && next !== panel) setPanel(next);
    const group = groupOf(pathname);
    if (group && groupsOpen[group] === false) {
      const next = { ...groupsOpen, [group]: true };
      setGroupsOpen(next);
      writeGroups(next);
    }
  }

  const q = query.trim().toLowerCase();
  const groups = navGroupsFor(who)
    .map((g) => ({ ...g, pages: g.pages.filter((p) => pageMatches(p, q)) }))
    .filter((g) => g.pages.length > 0);
  const firstHit = groups[0]?.pages[0];
  const work = groups.find((g) => g.id === WORK);
  const setup = groups.filter((g) => g.id !== WORK);
  // Somebody with no work page at all (no chat, no tasks) has only Setup to look at.
  const onSetup = setup.length > 0 && (panel === "setup" || !work);
  // Another panel, or another search, is read from its top, not from where the last one was left.
  useLayoutEffect(() => {
    if (navRef.current) navRef.current.scrollTop = 0;
  }, [onSetup, q]);
  const alerts = useNotificationList();
  // Reminders that have come due and were not dismissed: the number beside Reminders.
  const due = alerts.filter((n) => n.kind === "reminder" && n.resolvedAt == null).length;

  const toggleGroup = (id: string) => {
    if (q) {
      const next = new Set(searchFolded);
      if (!next.delete(id)) next.add(id);
      setSearchFolded(next);
      return;
    }
    const next = { ...groupsOpen, [id]: groupsOpen[id] === false };
    setGroupsOpen(next);
    writeGroups(next);
  };

  const close = () => setNavOpen(false);
  const navigated = () => {
    setQuery("");
    close();
  };

  // Ctrl K (⌘K on a Mac) searches the pages from anywhere: it widens a collapsed sidebar,
  // or opens the drawer on a narrow window, then puts the caret in the field.
  const openSearch = () => {
    const narrow = window.matchMedia?.("(max-width: 767px)").matches ?? false;
    // The field has to be on screen before it can take focus, and focus has to move now:
    // a frame later, the first letters typed after the shortcut land in whatever had it.
    flushSync(() => {
      if (!narrow && collapsed) toggleCollapsed();
      if (narrow && !navOpen) setNavOpen(true);
    });
    inputRef.current?.focus();
    inputRef.current?.select();
  };
  const onShortcut = useEffectEvent(openSearch);
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if ((event.ctrlKey || event.metaKey) && !event.altKey && event.key.toLowerCase() === "k") {
        event.preventDefault();
        onShortcut();
      }
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, []);

  const visibleItems = () =>
    Array.from(navRef.current?.querySelectorAll<HTMLElement>("[data-nav-item]") ?? []).filter(
      (el) => !el.closest("[hidden]") && (typeof el.checkVisibility !== "function" || el.checkVisibility()),
    );

  const onSearchKey = (event: KeyboardEvent_<HTMLInputElement>) => {
    if (event.key === "Escape" && query) {
      event.preventDefault();
      event.stopPropagation();
      setQuery("");
    } else if (event.key === "ArrowDown") {
      const first = visibleItems()[0];
      if (first) {
        event.preventDefault();
        first.focus();
      }
    } else if (event.key === "Enter" && q) {
      // The first page that matches, and with none the chats: a search nobody filed as a page.
      event.preventDefault();
      if (firstHit) void navigate(firstHit.to);
      else if (chatty) void navigate(`/agent/chats?q=${encodeURIComponent(query.trim())}`);
      else return;
      navigated();
    }
  };

  const onListKey = (event: KeyboardEvent_<HTMLElement>) => {
    const items = visibleItems();
    const at = items.indexOf(document.activeElement as HTMLElement);
    if (at < 0) return;
    if (event.key === "Escape" && query) {
      event.preventDefault();
      event.stopPropagation();
      setQuery("");
      inputRef.current?.focus();
      return;
    }
    if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
    event.preventDefault();
    if (event.key === "ArrowUp" && at === 0) {
      inputRef.current?.focus();
      return;
    }
    items[Math.min(items.length - 1, Math.max(0, at + (event.key === "ArrowDown" ? 1 : -1)))]?.focus();
  };

  const chatty = who?.agentEnabled === true && can(who, "chat", "view");
  const item = (page: NavPage) => (
    <Item
      key={page.id}
      page={page}
      query={q}
      onNavigate={navigated}
      collapsed={collapsed}
      compact={groupOf(page.to) !== WORK}
      count={page.id === "reminders" ? due : 0}
      countLabel="due"
    />
  );
  const folder = (group: NavGroup) => (
    <Folder
      key={group.id}
      group={group}
      open={q ? !searchFolded.has(group.id) : groupsOpen[group.id] !== false}
      onToggle={() => toggleGroup(group.id)}
      collapsed={collapsed}
    >
      {group.pages.map(item)}
    </Folder>
  );
  const collapseLabel = collapsed ? "Expand sidebar" : "Collapse sidebar";
  return (
    <>
      {navOpen ? (
        <button
          type="button"
          aria-label="Close navigation"
          className="fixed inset-x-0 top-16 bottom-0 z-30 bg-[#071018]/66 md:hidden"
          onClick={close}
        />
      ) : null}
      <aside
        id="app-nav"
        aria-label="Primary application navigation"
        className={cn(
          "z-40 flex h-full w-[280px] shrink-0 flex-col border-r border-border bg-panel text-fg",
          collapsed && "md:w-[72px]",
          "max-md:fixed max-md:top-16 max-md:bottom-0 max-md:left-0 max-md:h-auto max-md:w-[min(300px,84vw)] max-md:shadow-[10px_0_28px_#0002]",
          navOpen ? "max-md:flex" : "max-md:hidden",
        )}
      >
        <Wordmark collapsed={collapsed}>
          <button
            type="button"
            aria-pressed={collapsed}
            aria-controls="app-nav"
            aria-label={collapseLabel}
            title={collapseLabel}
            onClick={() => {
              setQuery("");
              toggleCollapsed();
            }}
            className="hidden size-9 shrink-0 place-items-center rounded-md text-muted hover:bg-raised hover:text-fg md:grid"
          >
            <CollapseIcon className={cn(collapsed && "rotate-180")} />
          </button>
        </Wordmark>

        {who ? (
          <div role="search" className="px-2 pb-0.5">
            <div className={cn("relative", collapsed && "md:hidden")}>
              <SearchIcon className="pointer-events-none absolute top-1/2 left-3 -translate-y-1/2 text-muted" />
              <label className="sr-only" htmlFor="nav-search">
                {chatty ? "Search chats and pages" : "Search pages"}
              </label>
              <input
                ref={inputRef}
                id="nav-search"
                type="search"
                placeholder="Search"
                autoComplete="off"
                spellCheck={false}
                aria-controls="app-nav-list"
                value={query}
                onChange={(event) => setQuery(event.target.value)}
                onKeyDown={onSearchKey}
                className={cn(
                  "peer block min-h-11 w-full rounded-md border border-border bg-background pr-16 pl-10 text-sm text-fg placeholder:text-muted",
                  "hover:border-line-strong focus-visible:border-line-strong focus-visible:outline-3 focus-visible:outline-offset-2 focus-visible:outline-ring",
                  "[&::-webkit-search-cancel-button]:appearance-none",
                )}
              />
              <kbd
                aria-hidden
                className="pointer-events-none absolute top-1/2 right-2.5 hidden -translate-y-1/2 rounded-sm md:block border border-border bg-raised px-1.5 font-mono text-xs leading-5 font-semibold whitespace-nowrap text-muted peer-[:not(:placeholder-shown)]:hidden"
              >
                {shortcutLabel}
              </kbd>
            </div>
            <button
              type="button"
              aria-label="Search pages"
              title="Search pages"
              onClick={openSearch}
              className={cn(
                "hidden min-h-11 w-full place-items-center rounded-md border border-transparent text-soft hover:border-border hover:bg-raised hover:text-fg",
                collapsed && "md:grid",
              )}
            >
              <SearchIcon />
            </button>
          </div>
        ) : null}

        <nav
          ref={navRef}
          id="app-nav-list"
          aria-label="Primary"
          onKeyDown={onListKey}
          onClickCapture={onListClick}
          onDoubleClickCapture={onListClick}
          className="flex min-h-0 flex-1 flex-col overflow-x-hidden overflow-y-auto px-2 pt-1.5 pb-3"
        >
          {q ? (
            // A search looks through both panels at once, and through the chats.
            <>
              {groups.map(folder)}
              {groups.length === 0 ? (
            <div role="status" className="mx-3 my-2 grid justify-items-start gap-2 text-sm text-soft">
              <p className="[overflow-wrap:anywhere]">No pages match “{query.trim()}”.</p>
              <button
                type="button"
                onClick={() => {
                  setQuery("");
                  inputRef.current?.focus();
                }}
                className="min-h-11 rounded-md border border-line-strong bg-background px-3 font-semibold text-fg hover:bg-raised"
              >
                Clear search
              </button>
            </div>
              ) : null}
              {/* The phone's drawer is never collapsed, whatever the wide sidebar was left as. */}
              <div className={cn(collapsed && "md:hidden")}>
                <SidebarChats query={query.trim()} onNavigate={navigated} />
              </div>
            </>
          ) : onSetup ? (
            <div key="setup" data-nav-panel="setup" onAnimationEnd={slid} className={cn("flex flex-col", moved && "nav-panel-in-right")}>
              {work ? (
                <button
                  ref={backRef}
                  type="button"
                  data-nav-item=""
                  aria-label="Back to work"
                  title="Back to work"
                  onClick={() => swapPanel("work")}
                  className={cn(
                    "mb-2 flex min-h-11 w-full items-center gap-3 rounded-md border border-transparent px-3 text-left text-base font-semibold text-fg",
                    "hover:border-border hover:bg-raised hover:text-fg",
                    collapsed && "md:justify-center md:px-0",
                  )}
                >
                  <ArrowLeft aria-hidden className="size-[18px] shrink-0 stroke-[1.8]" />
                  <span className={cn(collapsed && "md:hidden")}>Back to work</span>
                </button>
              ) : null}
              {setup.map(folder)}
            </div>
          ) : (
            <div key="work" data-nav-panel="work" onAnimationEnd={slid} className={cn("flex flex-col", moved && "nav-panel-in-left")}>
              {work ? (
                <div role="group" aria-label={work.label} className="flex flex-col gap-0.5">
                  {work.pages.map(item)}
                </div>
              ) : null}
              {collapsed && chatty ? (
                <Link
                  to="/agent/chats"
                  data-nav-item=""
                  aria-label="All chats"
                  title="All chats"
                  aria-current={pathname === "/agent/chats" ? "page" : undefined}
                  className={cn(
                    "mt-2 hidden min-h-11 place-items-center rounded-md border border-transparent border-t-border pt-2 text-soft md:grid",
                    "hover:bg-raised hover:text-fg",
                    pathname === "/agent/chats" && "bg-raised text-fg",
                  )}
                >
                  <MessagesSquare aria-hidden className="size-[18px] stroke-[1.8]" />
                </Link>
              ) : null}
              <div className={cn(collapsed && "md:hidden")}>
                <SidebarChats query="" onNavigate={navigated} />
              </div>
            </div>
          )}
        </nav>

        {setup.length > 0 && work && !q ? (
          <div className="border-t border-border px-2 pt-2">
            <button
              ref={setupRef}
              type="button"
              data-testid="nav-setup"
              aria-label="Setup"
              title="Setup: assistants, access, compute and the organization"
              aria-pressed={onSetup}
              onClick={() => swapPanel(onSetup ? "work" : "setup")}
              className={cn(
                "group/setup flex min-h-11 w-full items-center gap-3 rounded-md border border-transparent pr-2.5 pl-3 text-left text-base font-normal text-soft",
                "hover:border-border hover:bg-raised hover:text-fg",
                onSetup && "border-border bg-raised text-fg",
                collapsed && "md:justify-center md:px-0",
              )}
            >
              <SlidersHorizontal aria-hidden className="size-[18px] shrink-0 stroke-[1.8]" />
              <span className={cn("min-w-0 flex-1", collapsed && "md:hidden")}>Setup</span>
              <ChevronRight
                aria-hidden
                className={cn(
                  "size-3.5 shrink-0 stroke-2 text-muted transition-transform duration-150 group-hover/setup:translate-x-0.5 motion-reduce:transition-none",
                  collapsed && "md:hidden",
                )}
              />
            </button>
          </div>
        ) : null}

        <div
          className={cn(
            "flex items-center gap-0.5 p-2",
            setup.length > 0 && work && !q ? "pt-1" : "border-t border-border",
            collapsed && "md:flex-col-reverse",
          )}
        >
          <div className="min-w-0 flex-1">
            <AccountMenu who={who} collapsed={collapsed} />
          </div>
          <ThemeToggle />
        </div>
      </aside>
    </>
  );
}

function accountSubtitle(who: Viewer | undefined, label: string) {
  if (!who) return __PODIUM_VERSION__;
  // What they may do here; the address is in the menu. Roles are empty until somebody owns the
  // instance, and then it is the address.
  if (who.kind === IdentityKind.USER) {
    return who.roles.length > 0 ? roleLabel(canonicalRole(who.roles)) : who.login || label;
  }
  return __PODIUM_VERSION__;
}

/**
 * AccountMenu is the sidebar footer: avatar, name, and for a Google session the way to
 * your account and Sign out. Your account is personal, so it is here and not a sidebar page.
 */
function AccountMenu({ who, collapsed }: { who: Viewer | undefined; collapsed: boolean }) {
  const label = viewerLabel(who);
  const subtitle = accountSubtitle(who, label.text);
  const canSignOut = Boolean(who?.googleAuthEnabled && who.kind === IdentityKind.USER);
  const picture = who?.pictureUrl ? "/auth/picture" : "";

  const identity = (
    <>
      <Avatar
        src={picture}
        label={label.text}
        className="size-7 rounded-md border-0 bg-fg text-xs text-background"
      />
      <span className={cn("min-w-0 flex-1 text-left", collapsed && "md:hidden")}>
        <span className="block truncate text-base leading-5 font-bold text-fg">{label.text}</span>
        <span className="block truncate text-sm leading-[18px] font-normal text-muted">{subtitle}</span>
      </span>
    </>
  );

  if (!canSignOut) {
    return (
      <div
        className={cn("flex min-h-[52px] w-full items-center gap-[7px] rounded-md border border-transparent px-[7px]", collapsed && "md:justify-center md:px-0")}
        title={label.title}
      >
        {identity}
      </div>
    );
  }

  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        className={cn(
          "flex min-h-[52px] w-full items-center gap-[7px] rounded-md border border-transparent pr-2.5 pl-[7px] text-left",
          "hover:border-border hover:bg-raised",
          "data-[state=open]:border-border data-[state=open]:bg-raised",
          collapsed && "md:justify-center md:px-0",
        )}
        aria-label={label.text}
        title={label.title}
      >
        {identity}
        <ChevronDown className={cn("size-3.5 shrink-0 stroke-2 text-muted", collapsed && "md:hidden")} />
      </DropdownMenuTrigger>
      <DropdownMenuContent side="top" align="start" className="w-[min(300px,calc(100vw-2rem))]">
        <div className="px-3 py-2">
          <div className="text-base font-semibold text-fg">Account</div>
          <div className="mt-1 truncate text-sm text-soft">{label.text}</div>
          <div className="truncate text-xs text-muted">{who?.login || subtitle}</div>
        </div>
        <DropdownMenuSeparator />
        <DropdownMenuItem asChild>
          <Link to="/agent/settings/account">
            <UserRound />
            Your account
          </Link>
        </DropdownMenuItem>
        <DropdownMenuItem asChild>
          <a href="/auth/logout">
            <LogOut />
            Sign out
          </a>
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
