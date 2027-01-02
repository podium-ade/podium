import { beforeEach, describe, expect, it, vi } from "vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter, useLocation, useNavigate } from "react-router";
import { fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { create, type MessageInitShape } from "@bufbuild/protobuf";
import { timestampFromDate } from "@bufbuild/protobuf/wkt";
import { ChatSchema } from "../gen/podium/agent/v1/agent_pb";
import { IdentityKind } from "../gen/podium/v1/identity_pb";
import { ViewerContext, type Viewer } from "../lib/identity";
import { resetNotificationsForTests, writeNotifications, type AppNotification } from "../lib/notifications";
import { RoleAdmin, RoleMember, RoleOwner } from "../lib/rbac";
import { Header } from "./Header";
import { NAV_ICON_PATHS, type NavIconName } from "./NavIcon";
import { ShellStateProvider } from "./shell";
import { TooltipProvider } from "./ui/tooltip";

// The sidebar lists the viewer's chats (components/SidebarChats), so it asks the conductor.
const api = {
  listChats: vi.fn(),
};

vi.mock("../lib/client", async () => {
  const actual = await vi.importActual<typeof import("../lib/client")>("../lib/client");
  return {
    ...actual,
    agent: new Proxy(
      {},
      { get: (_t, name: string) => (...a: unknown[]) => (api as Record<string, (...a: unknown[]) => unknown>)[name]?.(...a) },
    ),
  };
});

const base: Viewer = {
  login: "local",
  displayName: "",
  kind: IdentityKind.LOCAL_TOKEN,
  agentEnabled: false,
  serverVersion: "dev",
  roles: [],
  claimed: false,
  hostedDomain: "",
  canClaim: false,
  googleAuthEnabled: false,
  claimDomain: "",
  pictureUrl: "",
};

/** Where says where the router is, and Go moves it as a link elsewhere on the page would. */
function Where() {
  const loc = useLocation();
  return (
    <p data-testid="where">
      {loc.pathname}
      {loc.search}
    </p>
  );
}

function Go() {
  const navigate = useNavigate();
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        void navigate(new FormData(e.currentTarget).get("to") as string);
      }}
    >
      <input name="to" aria-label="go to" />
    </form>
  );
}

async function go(path: string) {
  const field = screen.getByLabelText("go to");
  await userEvent.clear(field);
  await userEvent.type(field, `${path}{Enter}`);
}

function mount(who: Viewer | undefined, path = "/") {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <ViewerContext value={who}>
      <QueryClientProvider client={qc}>
        <TooltipProvider>
          <MemoryRouter initialEntries={[path]}>
            <ShellStateProvider>
              <Header />
            </ShellStateProvider>
            <Where />
            <Go />
          </MemoryRouter>
        </TooltipProvider>
      </QueryClientProvider>
    </ViewerContext>,
  );
}

const human: Viewer = {
  ...base,
  agentEnabled: true,
  login: "bob@acme.com",
  displayName: "Bob",
  kind: IdentityKind.USER,
  roles: [RoleMember],
  claimed: true,
  googleAuthEnabled: true,
  hostedDomain: "acme.com",
};

/** With a conductor, and every right: the local token. */
const full: Viewer = { ...base, agentEnabled: true };

const NOW = Date.now();

function chat(id: string, minutesAgo: number, init: MessageInitShape<typeof ChatSchema> = {}) {
  return create(ChatSchema, {
    id,
    title: id,
    login: "local",
    lastMessageAt: timestampFromDate(new Date(NOW - minutesAgo * 60_000)),
    ...init,
  });
}

function alert(over: Partial<AppNotification> = {}): AppNotification {
  return {
    id: "n1",
    key: "inbox:1",
    level: "alert",
    kind: "reminder",
    title: "Reminder",
    body: "Check the price list",
    href: "/agent/reminders",
    action: "Open",
    createdAt: NOW - 60_000,
    ...over,
  };
}

function groupLinks(name: string) {
  return within(screen.getByRole("group", { name }))
    .getAllByRole("link")
    .map((link) => link.getAttribute("aria-label"));
}

/** The pages on screen, in order: every link inside a sidebar group, by its name. */
function pageLinks() {
  return screen
    .queryAllByRole("group")
    .flatMap((group) => within(group).queryAllByRole("link"))
    .map((link) => link.getAttribute("aria-label"));
}

function panel() {
  return document.querySelector<HTMLElement>("[data-nav-panel]");
}

const openSetup = () => userEvent.click(screen.getByTestId("nav-setup"));
const backToWork = () => userEvent.click(screen.getByRole("button", { name: "Back to work" }));
const search = () => screen.getByRole("searchbox");

describe("Header", () => {
  beforeEach(() => {
    localStorage.clear();
    resetNotificationsForTests();
    api.listChats.mockReset();
    api.listChats.mockResolvedValue({ chats: [] });
  });

  it("always offers the screens every control plane has", async () => {
    mount(base);
    expect(screen.getByRole("link", { name: "Tasks" })).toHaveAttribute("href", "/tasks");
    // What is set up once is one step away, on the Setup panel.
    await openSetup();
    for (const label of ["Nodes", "Secrets", "Registries", "Sandboxes"]) {
      expect(screen.getByRole("link", { name: label })).toBeInTheDocument();
    }
    // Members, and the rest of what the organization shares, are sections of its Settings.
    expect(screen.getByRole("link", { name: "Settings" })).toHaveAttribute("href", "/org/settings");
    expect(screen.queryByRole("link", { name: "Members" })).toBeNull();
    // No conductor, no chats: the sidebar does not ask for any.
    expect(api.listChats).not.toHaveBeenCalled();
  });

  it("puts the work pages first, without a heading, and the rest behind Setup in groups", async () => {
    mount(full);
    // Work is the panel itself: no group to fold.
    expect(screen.queryByRole("button", { name: "Work" })).toBeNull();
    expect(groupLinks("Work")).toEqual(["Home", "Issues", "Routines", "Reminders", "Tasks"]);
    // A conversation is not a page: the chats are listed under the work pages instead.
    expect(screen.queryByRole("link", { name: "Chat" })).toBeNull();
    // Sessions is hidden for now, though its page still answers at its address.
    expect(screen.queryByRole("link", { name: "Sessions" })).toBeNull();
    expect(screen.queryByRole("group", { name: "Agents" })).toBeNull();

    await openSetup();
    const toggles = screen
      .getAllByRole("button", { expanded: true })
      .map((button) => button.textContent);
    expect(toggles).toEqual(["Agents", "Access", "Compute", "Organization"]);
    expect(groupLinks("Agents")).toEqual(["Assistants", "Playbooks", "Skills", "Memory", "MCP servers"]);
    expect(groupLinks("Access")).toEqual(["Channels", "Secrets"]);
    expect(groupLinks("Compute")).toEqual(["Models", "Nodes", "Sandboxes", "Registries"]);
    // Routines appears once, under Work: the admin's view of everyone's is a section of Settings.
    expect(groupLinks("Organization")).toEqual(["Usage", "Settings"]);
    expect(screen.queryByRole("group", { name: "Work" })).toBeNull();
  });

  it("switches between the work panel and Setup, both ways", async () => {
    mount(full);
    expect(panel()).toHaveAttribute("data-nav-panel", "work");
    expect(screen.getByRole("region", { name: "Chats" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Back to work" })).toBeNull();

    await openSetup();
    expect(panel()).toHaveAttribute("data-nav-panel", "setup");
    // Setup replaces the work pages and the chats; its own way in stays, pressed.
    expect(screen.queryByRole("link", { name: "Home" })).toBeNull();
    expect(screen.queryByRole("region", { name: "Chats" })).toBeNull();
    expect(screen.getByTestId("nav-setup")).toHaveAttribute("aria-pressed", "true");
    // Opening a panel goes nowhere.
    expect(screen.getByTestId("where")).toHaveTextContent("/");

    await backToWork();
    expect(panel()).toHaveAttribute("data-nav-panel", "work");
    expect(screen.getByRole("link", { name: "Home" })).toBeInTheDocument();
    expect(screen.getByTestId("nav-setup")).toHaveAttribute("aria-pressed", "false");
    expect(screen.queryByRole("group", { name: "Agents" })).toBeNull();

    // The same button goes back, too.
    await openSetup();
    await openSetup();
    expect(panel()).toHaveAttribute("data-nav-panel", "work");
    expect(screen.getByTestId("nav-setup")).toHaveFocus();
  });

  it("carries the theme switch at its foot, and the role under a person's name", () => {
    mount({ ...human, roles: [RoleAdmin] });
    expect(screen.getByRole("button", { name: /Switch to (dark|light) theme/ })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Bob" })).toHaveTextContent("Admin");
  });

  it("slides a panel in only once one has replaced the other", async () => {
    mount(full);
    // The first paint is not an entrance.
    expect(panel()?.className).not.toMatch(/nav-panel-in-/);
    await openSetup();
    expect(panel()).toHaveClass("nav-panel-in-right");
    await backToWork();
    expect(panel()).toHaveClass("nav-panel-in-left");
    expect(panel()).not.toHaveClass("nav-panel-in-right");
  });

  it("does not slide on a first paint that opens on Setup either", () => {
    mount(full, "/agent/skills");
    expect(panel()).toHaveAttribute("data-nav-panel", "setup");
    expect(panel()?.className).not.toMatch(/nav-panel-in-/);
  });

  it("opens on the panel the page belongs to, and follows the route from there", async () => {
    mount(full, "/agent/skills");
    expect(panel()).toHaveAttribute("data-nav-panel", "setup");
    expect(screen.getByRole("link", { name: "Skills" })).toHaveAttribute("aria-current", "page");

    // A work page, reached from anywhere, brings the work panel with it.
    await go("/tasks");
    expect(panel()).toHaveAttribute("data-nav-panel", "work");
    expect(panel()).toHaveClass("nav-panel-in-left");
    expect(screen.getByRole("link", { name: "Tasks" })).toHaveAttribute("aria-current", "page");

    await go("/nodes");
    expect(panel()).toHaveAttribute("data-nav-panel", "setup");
    expect(panel()).toHaveClass("nav-panel-in-right");

    // An open chat is work, though Chat is no entry of the sidebar.
    await go("/agent/chat/chat_01abc");
    expect(panel()).toHaveAttribute("data-nav-panel", "work");
  });

  it("follows a link clicked inside a panel", async () => {
    mount(full);
    await openSetup();
    await userEvent.click(screen.getByRole("link", { name: "Assistants" }));
    expect(screen.getByTestId("where")).toHaveTextContent("/agent/assistants");
    expect(panel()).toHaveAttribute("data-nav-panel", "setup");
    await backToWork();
    // Looking at the work panel from a setup page changes nothing until a page is picked.
    expect(screen.getByTestId("where")).toHaveTextContent("/agent/assistants");
    await userEvent.click(screen.getByRole("link", { name: "Routines" }));
    expect(screen.getByTestId("where")).toHaveTextContent("/agent/routines");
    expect(panel()).toHaveAttribute("data-nav-panel", "work");
  });

  it("leaves the panel as it was on a page that belongs to neither", async () => {
    mount(full, "/agent/skills");
    await go("/notifications");
    expect(panel()).toHaveAttribute("data-nav-panel", "setup");
    await go("/agent/settings/account");
    expect(panel()).toHaveAttribute("data-nav-panel", "setup");

    await backToWork();
    await go("/notifications");
    expect(panel()).toHaveAttribute("data-nav-panel", "work");
  });

  it("opens on work for a first page that belongs to neither panel", () => {
    mount(full, "/notifications");
    expect(panel()).toHaveAttribute("data-nav-panel", "work");
  });

  it("shows only Setup, with no way back, to somebody with no work page", () => {
    // Roles that give compute and nothing else: no chat, no issues, no routines, no tasks.
    mount({ ...human, roles: ["ops"], permissions: { compute: "view" } });
    expect(panel()).toHaveAttribute("data-nav-panel", "setup");
    expect(screen.queryByRole("button", { name: "Back to work" })).toBeNull();
    expect(screen.queryByTestId("nav-setup")).toBeNull();
    expect(pageLinks()).toEqual(["Secrets", "Models", "Nodes", "Sandboxes", "Registries", "Settings"]);
    // And no chats of theirs to list or search.
    expect(screen.queryByRole("region", { name: "Chats" })).toBeNull();
    expect(screen.getByRole("searchbox", { name: "Search pages" })).toBeInTheDocument();
    expect(api.listChats).not.toHaveBeenCalled();
  });

  it("links the viewer's own settings and the organization's to their addresses", async () => {
    mount(full);
    await openSetup();
    expect(screen.getByRole("link", { name: "Models" })).toHaveAttribute("href", "/agent/settings/models");
    expect(screen.getByRole("link", { name: "Settings" })).toHaveAttribute("href", "/org/settings");
    expect(screen.queryByRole("link", { name: "Connections" })).toBeNull();
    expect(screen.queryByRole("link", { name: "Backend" })).toBeNull();
  });

  it("names the deployment in the wordmark once an admin renames it", () => {
    const view = mount(base);
    expect(screen.getByText("podium")).toBeInTheDocument();
    view.unmount();
    mount({ ...base, deploymentName: "Acme AI" });
    expect(screen.getByText("Acme AI")).toBeInTheDocument();
    expect(screen.queryByText("podium")).toBeNull();
  });

  // A control plane with no conductor has no Agent screen worth reaching, and WhoAmI is what
  // says so. A server built before agent_enabled existed sends nothing and reads as false.
  it("drops the conductor's pages, the Agents group and the chats when the server has none", async () => {
    mount(base);
    expect(groupLinks("Work")).toEqual(["Tasks"]);
    expect(screen.queryByRole("region", { name: "Chats" })).toBeNull();
    expect(screen.queryByTestId("chat-new")).toBeNull();
    await openSetup();
    expect(screen.queryByRole("group", { name: "Agents" })).toBeNull();
    for (const label of ["Home", "Chat", "Sessions", "Assistants", "Playbooks", "Models", "Backend", "Connections", "Channels", "Usage"]) {
      expect(screen.queryByRole("link", { name: label })).toBeNull();
    }
  });

  it("shows nothing before WhoAmI has answered at all", () => {
    mount(undefined);
    expect(screen.queryByRole("link", { name: "Tasks" })).toBeNull();
    expect(screen.queryByRole("searchbox")).toBeNull();
    expect(screen.queryByTestId("nav-setup")).toBeNull();
    expect(api.listChats).not.toHaveBeenCalled();
  });

  it("gives organization Settings to a member, an admin and an owner alike", async () => {
    // Which sections each of them gets is the page's business (OrgSettingsPage.test).
    for (const roles of [[RoleMember], [RoleAdmin], [RoleOwner]]) {
      const view = mount({ ...human, roles });
      await openSetup();
      expect(screen.getByRole("link", { name: "Assistants" })).toHaveAttribute("href", "/agent/assistants");
      expect(screen.getByRole("link", { name: "Models" })).toBeInTheDocument();
      expect(screen.getByRole("link", { name: "Settings" })).toBeInTheDocument();
      expect(screen.queryByRole("link", { name: "Connections" })).toBeNull();
      view.unmount();
    }
  });

  it("lights each page on its own route and nothing else", () => {
    const cases: [string, string][] = [
      ["/", "Home"],
      ["/tasks", "Tasks"],
      ["/agent/assistants", "Assistants"],
      ["/agent/playbooks", "Playbooks"],
      ["/agent/mcp", "MCP servers"],
      ["/agent/channels", "Channels"],
      ["/agent/settings/models", "Models"],
      ["/org/settings", "Settings"],
      ["/org/settings/members", "Settings"],
      ["/org/settings/connections", "Settings"],
      ["/agent/routines", "Routines"],
      ["/agent/reminders", "Reminders"],
    ];
    for (const [path, label] of cases) {
      const view = mount(full, path);
      const current = screen.getAllByRole("link").filter((link) => link.getAttribute("aria-current") === "page");
      expect(current.map((link) => link.getAttribute("aria-label")), path).toEqual([label]);
      view.unmount();
    }
  });

  it("lights no page for a conversation: its own row in the chat list is where you are", async () => {
    api.listChats.mockResolvedValue({ chats: [chat("chat_01abc", 5, { title: "Refund policy wording" }), chat("chat_02", 9)] });
    // The bare chat addresses are no page of the sidebar any more (they lead to Home).
    for (const path of ["/agent/chat", "/agent/chat/a/pers_01"]) {
      const view = mount(full, path);
      await screen.findAllByTestId("chat-row");
      expect(screen.getAllByRole("link").filter((link) => link.getAttribute("aria-current")), path).toEqual([]);
      view.unmount();
    }
    for (const path of ["/agent/chat/chat_01abc", "/agent/chat/a/pers_01/chat_01abc"]) {
      const view = mount(full, path);
      await screen.findAllByTestId("chat-row");
      const current = screen.getAllByRole("link").filter((link) => link.getAttribute("aria-current") === "page");
      expect(current.map((link) => link.textContent), path).toEqual(["Refund policy wording"]);
      view.unmount();
    }
  });

  it("lists the viewer's chats under the work pages, with All chats at their head", async () => {
    api.listChats.mockResolvedValue({
      chats: [chat("old", 90, { title: "Supplier price list" }), chat("new", 2, { title: "Checkout tests failing" })],
    });
    mount(full);
    const chats = screen.getByRole("region", { name: "Chats" });
    const rows = await within(chats).findAllByTestId("chat-row");
    expect(rows.map((row) => row.textContent)).toEqual(["Checkout tests failing", "Supplier price list"]);
    expect(rows[0]).toHaveAttribute("href", "/agent/chat/new");
    expect(api.listChats).toHaveBeenCalledWith({ page: { limit: 200, cursor: "" } });
    // All chats comes before the rows, and New chat starts on Home.
    const all = within(chats).getByTestId("chat-all");
    expect(all).toHaveAttribute("href", "/agent/chats");
    expect(all.compareDocumentPosition(rows[0]) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(within(chats).getByRole("link", { name: "New chat" })).toHaveAttribute("href", "/");
    // The chats come after the work pages, in the same panel.
    const work = screen.getByRole("group", { name: "Work" });
    expect(work.compareDocumentPosition(chats) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(panel()).toContainElement(chats);
  });

  it("lights All chats on its page", async () => {
    mount(full, "/agent/chats");
    expect(panel()).toHaveAttribute("data-nav-panel", "work");
    const current = screen.getAllByRole("link").filter((link) => link.getAttribute("aria-current") === "page");
    expect(current).toEqual([screen.getByTestId("chat-all")]);
  });

  it("counts the reminders that have come due beside Reminders", () => {
    writeNotifications([
      alert({ id: "a", key: "inbox:a" }),
      alert({ id: "b", key: "inbox:b" }),
      // One already dismissed, and things that are not reminders, are not counted.
      alert({ id: "c", key: "inbox:c", resolvedAt: NOW }),
      alert({ id: "d", key: "inbox:d", kind: "question" }),
      alert({ id: "e", key: "inbox:e", kind: "routine" }),
    ]);
    mount(full);
    expect(screen.getByTestId("nav-count-reminders")).toHaveTextContent("2");
    const link = screen.getByRole("link", { name: "Reminders, 2 due" });
    expect(link).toHaveAttribute("href", "/agent/reminders");
    // No other page carries a number.
    expect(document.querySelectorAll('[data-testid^="nav-count-"]')).toHaveLength(1);
  });

  it("draws no count when no reminder is due, and stops at 99+", () => {
    const none = mount(full);
    expect(screen.queryByTestId("nav-count-reminders")).toBeNull();
    expect(screen.getByRole("link", { name: "Reminders" })).toBeInTheDocument();
    none.unmount();

    writeNotifications(Array.from({ length: 120 }, (_, i) => alert({ id: `r${i}`, key: `inbox:r${i}` })));
    mount(full);
    expect(screen.getByTestId("nav-count-reminders")).toHaveTextContent("99+");
    expect(screen.getByRole("link", { name: "Reminders, 120 due" })).toBeInTheDocument();
  });

  it("closes a group, remembers it, and opens it again for a page inside it", async () => {
    const first = mount(full, "/tasks");
    await openSetup();
    const agents = screen.getByRole("button", { name: "Agents" });
    await userEvent.click(agents);
    expect(agents).toHaveAttribute("aria-expanded", "false");
    expect(screen.getByTitle("Playbooks")).not.toBeVisible();
    first.unmount();

    const again = mount(full, "/tasks");
    await openSetup();
    expect(screen.getByRole("button", { name: "Agents" })).toHaveAttribute("aria-expanded", "false");
    again.unmount();

    mount(full, "/agent/skills");
    expect(screen.getByRole("button", { name: "Agents" })).toHaveAttribute("aria-expanded", "true");
  });

  it("filters the pages by name and purpose, and says when nothing matches", async () => {
    mount(full);
    const field = screen.getByRole("searchbox", { name: "Search chats and pages" });

    await userEvent.type(field, "github");
    expect(pageLinks()).toEqual(["Settings"]);
    expect(screen.queryByRole("group", { name: "Work" })).toBeNull();

    await userEvent.clear(field);
    await userEvent.type(field, "sec");
    expect(screen.getByRole("link", { name: "Secrets" }).querySelector("mark")).toHaveTextContent("Sec");

    await userEvent.clear(field);
    await userEvent.type(field, "zzz");
    expect(screen.getByRole("status")).toHaveTextContent("No pages match “zzz”.");
    expect(pageLinks()).toEqual([]);
    await userEvent.click(screen.getByRole("button", { name: "Clear search" }));
    expect(field).toHaveValue("");
    expect(field).toHaveFocus();
    expect(screen.getByRole("link", { name: "Home" })).toBeInTheDocument();
    expect(panel()).toHaveAttribute("data-nav-panel", "work");
  });

  it("searches both panels at once, whichever is open", async () => {
    mount(full);
    // From the work panel, a setup page and a work page are both hits, each under its group.
    await userEvent.type(search(), "re");
    expect(panel()).toBeNull();
    expect(pageLinks()).toContain("Reminders");
    expect(pageLinks()).toContain("Registries");
    expect(screen.getByRole("button", { name: "Work" })).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByRole("button", { name: "Compute" })).toHaveAttribute("aria-expanded", "true");
    // The way into Setup is not a search result.
    expect(screen.queryByTestId("nav-setup")).toBeNull();
    expect(screen.queryByRole("button", { name: "Back to work" })).toBeNull();

    await userEvent.clear(search());
    expect(panel()).toHaveAttribute("data-nav-panel", "work");
    await openSetup();
    await userEvent.type(search(), "remind");
    expect(pageLinks()).toEqual(["Reminders"]);
    // Clearing the search returns to the panel that was open.
    await userEvent.clear(search());
    expect(panel()).toHaveAttribute("data-nav-panel", "setup");
  });

  it("searches the viewer's chats along with the pages", async () => {
    api.listChats.mockResolvedValue({
      chats: [
        chat("c1", 30, { title: "Round tax per line item" }),
        chat("c2", 10, { title: "Newsletter draft", preview: "the tax note is in the footer" }),
        chat("c3", 5, { title: "Supplier price list" }),
      ],
    });
    mount(full);
    await screen.findAllByTestId("chat-row");
    await userEvent.type(search(), "tax");
    // No page is about tax, and the chats that mention it are still found, newest first.
    expect(screen.getByRole("status")).toHaveTextContent("No pages match “tax”.");
    const chats = screen.getByRole("region", { name: "Chats" });
    expect(within(chats).getAllByTestId("chat-row").map((row) => row.textContent)).toEqual([
      "Newsletter draft",
      "Round tax per line item",
    ]);
    const all = within(chats).getByTestId("chat-all");
    expect(all).toHaveTextContent("Search all chats");
    expect(all).toHaveAttribute("href", "/agent/chats?q=tax");

    // A page and a chat can both match.
    await userEvent.clear(search());
    await userEvent.type(search(), "price");
    expect(within(screen.getByRole("region", { name: "Chats" })).getAllByTestId("chat-row")).toHaveLength(1);
    await userEvent.clear(search());
    await userEvent.type(search(), "supplier");
    expect(screen.getByRole("link", { name: "Supplier price list" })).toHaveAttribute("href", "/agent/chat/c3");
  });

  it("opens every group with a hit while searching", async () => {
    mount(full);
    await openSetup();
    await userEvent.click(screen.getByRole("button", { name: "Compute" }));
    await userEvent.type(search(), "nodes");
    expect(screen.getByRole("button", { name: "Compute" })).toHaveAttribute("aria-expanded", "true");
  });

  // Search opens every group with a hit. Folding one of those is for that search only: the
  // fold the operator saved before searching is what comes back when the search clears.
  it("keeps the remembered folds when a group is toggled during a search", async () => {
    const first = mount(full);
    await openSetup();
    await userEvent.click(screen.getByRole("button", { name: "Compute" }));
    await userEvent.type(search(), "nodes");
    const compute = screen.getByRole("button", { name: "Compute" });
    expect(compute).toHaveAttribute("aria-expanded", "true");

    await userEvent.click(compute);
    expect(compute).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByRole("link", { name: "Nodes" })).toBeNull();

    await userEvent.clear(search());
    expect(screen.getByRole("button", { name: "Compute" })).toHaveAttribute("aria-expanded", "false");
    first.unmount();

    mount(full);
    await openSetup();
    expect(screen.getByRole("button", { name: "Compute" })).toHaveAttribute("aria-expanded", "false");
  });

  it("goes to the first hit on Enter, clears the search, and opens that page's panel", async () => {
    mount(full);
    await userEvent.type(search(), "llm{Enter}");
    expect(search()).toHaveValue("");
    expect(screen.getByTestId("where")).toHaveTextContent("/agent/settings/models");
    expect(panel()).toHaveAttribute("data-nav-panel", "setup");
    expect(screen.getByRole("link", { name: "Models" })).toHaveAttribute("aria-current", "page");
  });

  it("searches every chat on Enter when no page matches", async () => {
    mount(full);
    await userEvent.type(search(), "  late parcels & refunds {Enter}");
    // The search is the viewer's words: trimmed, and carried as one parameter.
    expect(screen.getByTestId("where")).toHaveTextContent("/agent/chats?q=late%20parcels%20%26%20refunds");
    expect(search()).toHaveValue("");
    expect(panel()).toHaveAttribute("data-nav-panel", "work");
  });

  it("goes nowhere on Enter with no hit when the viewer has no chats to search", async () => {
    mount(base);
    await userEvent.type(search(), "zzz{Enter}");
    expect(screen.getByTestId("where")).toHaveTextContent("/");
    expect(screen.getByTestId("where")).not.toHaveTextContent("chats");
    expect(search()).toHaveValue("zzz");
    expect(screen.getByRole("status")).toHaveTextContent("No pages match “zzz”.");
  });

  it("does nothing on Enter in an empty search", async () => {
    mount(full, "/tasks");
    await userEvent.type(search(), "{Enter}");
    await userEvent.type(search(), "   {Enter}");
    expect(screen.getByTestId("where")).toHaveTextContent("/tasks");
  });

  it("focuses the search on Ctrl K", async () => {
    mount(full);
    await userEvent.keyboard("{Control>}k{/Control}");
    // Focus moves with the shortcut, so the letters typed right after it are the search.
    await userEvent.keyboard("git");
    expect(search()).toHaveFocus();
    expect(search()).toHaveValue("git");
  });

  it("moves between pages with the arrow keys", async () => {
    mount(full);
    await userEvent.type(search(), "s");
    await userEvent.keyboard("{ArrowDown}");
    const first = within(screen.getByRole("navigation", { name: "Primary" })).getAllByRole("link")[0];
    expect(first).toHaveFocus();
    await userEvent.keyboard("{ArrowUp}");
    expect(search()).toHaveFocus();
  });

  it("walks the work pages, then the chats, with the arrow keys", async () => {
    api.listChats.mockResolvedValue({ chats: [chat("c1", 5, { title: "Refund policy wording" })] });
    mount(full);
    await screen.findByTestId("chat-row");
    search().focus();
    await userEvent.keyboard("{ArrowDown}");
    expect(screen.getByRole("link", { name: "Home" })).toHaveFocus();
    await userEvent.keyboard("{ArrowDown}{ArrowDown}{ArrowDown}{ArrowDown}");
    expect(screen.getByRole("link", { name: "Tasks" })).toHaveFocus();
    await userEvent.keyboard("{ArrowDown}");
    expect(screen.getByRole("link", { name: "New chat" })).toHaveFocus();
    await userEvent.keyboard("{ArrowDown}");
    expect(screen.getByTestId("chat-all")).toHaveFocus();
    await userEvent.keyboard("{ArrowDown}");
    expect(screen.getByTestId("chat-row")).toHaveFocus();
  });

  it("keeps the keyboard on the button that swaps the panels back", async () => {
    mount({ ...human, roles: [RoleOwner] });
    await userEvent.click(screen.getByTestId("nav-setup"));
    expect(screen.getByRole("button", { name: "Back to work" })).toHaveFocus();
    await userEvent.click(screen.getByRole("button", { name: "Back to work" }));
    expect(screen.getByTestId("nav-setup")).toHaveFocus();
  });

  it("opens one thing on a double click in the search results", async () => {
    mount({ ...human, roles: [RoleOwner] });
    await userEvent.type(screen.getByRole("searchbox"), "issues");
    const user = userEvent.setup();
    await user.click(screen.getByRole("link", { name: "Issues" }));
    expect(screen.getByTestId("where")).toHaveTextContent("/agent/issues");
    // The search is cleared and the list has moved: the second click lands on another page.
    fireEvent.click(screen.getByRole("link", { name: "Tasks" }), { detail: 2 });
    expect(screen.getByTestId("where")).toHaveTextContent("/agent/issues");
  });

  it("finds chats in the phone's drawer when the wide sidebar was left collapsed", async () => {
    localStorage.setItem("podium-relay-sidebar-collapsed", "true");
    api.listChats.mockResolvedValue({ chats: [create(ChatSchema, { id: "c1", title: "Late parcels" })], nextCursor: "" });
    mount(human);
    await userEvent.type(screen.getByRole("searchbox", { hidden: true }), "parcels");
    expect(await screen.findByText("Late parcels")).toBeInTheDocument();
  });

  it("starts the Setup panel's arrow keys at Back to work", async () => {
    mount(full);
    await openSetup();
    search().focus();
    await userEvent.keyboard("{ArrowDown}");
    expect(screen.getByRole("button", { name: "Back to work" })).toHaveFocus();
    await userEvent.keyboard("{ArrowDown}");
    expect(screen.getByRole("link", { name: "Assistants" })).toHaveFocus();
  });

  it("keeps a collapsed sidebar to icons: the work pages, All chats and Setup", async () => {
    localStorage.setItem("podium-relay-sidebar-collapsed", "true");
    mount(full);
    expect(screen.getByRole("button", { name: "Expand sidebar" })).toHaveAttribute("aria-pressed", "true");
    expect(groupLinks("Work")).toEqual(["Home", "Issues", "Routines", "Reminders", "Tasks"]);
    // The chat list has no room: one icon leads to every chat.
    const all = screen.getByTitle("All chats");
    expect(all).toHaveAttribute("href", "/agent/chats");
    expect(all).toHaveAccessibleName("All chats");
    expect(all.querySelector("svg")).not.toBeNull();

    await userEvent.click(screen.getByRole("button", { name: "Setup" }));
    expect(panel()).toHaveAttribute("data-nav-panel", "setup");
    expect(screen.queryByTitle("All chats")).toBeNull();
    // Every setup icon, with the way back at their head.
    expect(pageLinks()).toEqual([
      "Assistants", "Playbooks", "Skills", "Memory", "MCP servers",
      "Channels", "Secrets",
      "Models", "Nodes", "Sandboxes", "Registries",
      "Usage", "Settings",
    ]);
    await backToWork();
    expect(screen.getByTitle("All chats")).toBeInTheDocument();
  });

  it("lights the collapsed All chats icon on its page, and offers none without chats", () => {
    localStorage.setItem("podium-relay-sidebar-collapsed", "true");
    const view = mount(full, "/agent/chats");
    expect(screen.getByTitle("All chats")).toHaveAttribute("aria-current", "page");
    view.unmount();

    mount(base);
    expect(screen.queryByTitle("All chats")).toBeNull();
    expect(groupLinks("Work")).toEqual(["Tasks"]);
  });

  it("is full width unless the viewer collapsed it", () => {
    mount(full);
    expect(screen.getByRole("button", { name: "Collapse sidebar" })).toHaveAttribute("aria-pressed", "false");
    // Expanded, the chat list itself is the way to All chats: there is no second, icon-only link.
    expect(screen.queryByTitle("All chats")).toBeNull();
  });

  it("offers your account and Sign out for a Google Workspace session", async () => {
    mount({
      ...base,
      login: "alice@acme.com",
      displayName: "Alice",
      kind: IdentityKind.USER,
      googleAuthEnabled: true,
      hostedDomain: "acme.com",
    });
    await userEvent.click(screen.getByRole("button", { name: "Alice" }));
    expect(screen.getByRole("menuitem", { name: "Your account" })).toHaveAttribute(
      "href",
      "/agent/settings/account",
    );
    expect(screen.getByRole("menuitem", { name: "Sign out" })).toHaveAttribute(
      "href",
      "/auth/logout",
    );
  });

  it("does not offer Sign out under the local token", () => {
    mount(full);
    expect(screen.queryByRole("button", { name: "local" })).toBeNull();
    expect(screen.queryByRole("menuitem", { name: "Sign out" })).toBeNull();
  });

  it("shows the Google profile photo when WhoAmI has one", () => {
    mount({
      ...base,
      login: "alice@acme.com",
      displayName: "Alice",
      kind: IdentityKind.USER,
      googleAuthEnabled: true,
      pictureUrl: "https://lh3.googleusercontent.com/a/alice",
    });
    const img = screen.getByRole("presentation");
    expect(img).toHaveAttribute("src", "/auth/picture");
  });

  it("draws the design side-menu icons", async () => {
    mount(full);
    const check = (pages: [string, NavIconName][]) => {
      for (const [label, name] of pages) {
        const icon = screen.getByRole("link", { name: label }).querySelector("svg");
        expect(icon).toHaveAttribute("stroke-width", "1.8");
        expect(icon?.querySelector("path")).toHaveAttribute("d", NAV_ICON_PATHS[name]);
      }
    };
    check([
      ["Home", "home"],
      ["Issues", "issues"],
      ["Routines", "routines"],
      ["Reminders", "reminders"],
      ["Tasks", "tasks"],
    ]);
    const collapse = screen.getByRole("button", { name: "Collapse sidebar" }).querySelector("svg");
    expect(collapse?.querySelector("rect")).toHaveAttribute("width", "18");
    expect(collapse?.querySelector("path")).toHaveAttribute("d", "M9 4v16m7-11-3 3 3 3");
    // Setup and the way back carry a mark of their own.
    expect(screen.getByTestId("nav-setup").querySelector("svg")).not.toBeNull();

    await openSetup();
    expect(screen.getByRole("button", { name: "Back to work" }).querySelector("svg")).not.toBeNull();
    check([
      ["Assistants", "assistants"],
      ["Playbooks", "playbooks"],
      ["Skills", "skills"],
      ["Memory", "memory"],
      ["MCP servers", "mcp"],
      ["Channels", "channels"],
      ["Secrets", "secrets"],
      ["Models", "models"],
      ["Nodes", "nodes"],
      ["Sandboxes", "sandboxes"],
      ["Registries", "registries"],
      ["Usage", "usage"],
      ["Settings", "settings"],
    ]);
  });
});
