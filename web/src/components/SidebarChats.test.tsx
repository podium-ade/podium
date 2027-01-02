import { beforeEach, describe, expect, it, vi } from "vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter, useLocation } from "react-router";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { create } from "@bufbuild/protobuf";
import { timestampFromDate } from "@bufbuild/protobuf/wkt";
import { Code, ConnectError } from "@connectrpc/connect";
import { ChatLinearIssueSchema, ChatSchema, type Chat } from "../gen/podium/agent/v1/agent_pb";
import { IdentityKind } from "../gen/podium/v1/identity_pb";
import { ViewerContext, type Viewer } from "../lib/identity";
import { ShellStateProvider, useShell } from "./shell";
import { SidebarChats } from "./SidebarChats";
import { ToastHost } from "./Toast";

const listChats = vi.fn();
const renameChat = vi.fn();
const deleteChat = vi.fn();
const leaveChat = vi.fn();
const setChatRailHidden = vi.fn();
const setChatWatched = vi.fn();
const listChatMessages = vi.fn();

vi.mock("../lib/client", async () => {
  const actual = await vi.importActual<typeof import("../lib/client")>("../lib/client");
  return {
    ...actual,
    agent: {
      listChats: (...a: unknown[]) => listChats(...a),
      renameChat: (...a: unknown[]) => renameChat(...a),
      deleteChat: (...a: unknown[]) => deleteChat(...a),
      leaveChat: (...a: unknown[]) => leaveChat(...a),
      setChatRailHidden: (...a: unknown[]) => setChatRailHidden(...a),
      setChatWatched: (...a: unknown[]) => setChatWatched(...a),
      listChatMessages: (...a: unknown[]) => listChatMessages(...a),
    },
  };
});

const ago = (minutes: number) => timestampFromDate(new Date(Date.now() - minutes * 60_000));

/** row is one of the viewer's chats, last spoken in `minutes` ago. */
const row = (id: string, minutes: number, over: Record<string, unknown> = {}): Chat =>
  create(ChatSchema, {
    id,
    title: id,
    createdAt: ago(minutes + 5),
    lastMessageAt: ago(minutes),
    preview: "hello",
    origin: "web",
    login: "sam@fernhill.test",
    myRole: "owner",
    accessReason: "owner",
    ...over,
  });

const august = row("chat_01abc", 1, { title: "August numbers", preview: "how many active accounts" });

const ticket = row("c_eme6", 2, {
  title: "EME-6 Login is flaky",
  origin: "linear",
  login: "",
  myRole: "editor",
  linearIssue: create(ChatLinearIssueSchema, {
    identifier: "EME-6",
    title: "Login is flaky",
    stateName: "In Progress",
    stateType: "started",
  }),
});

const member: Viewer = {
  login: "sam@fernhill.test",
  displayName: "Sam Rivera",
  kind: IdentityKind.USER,
  agentEnabled: true,
  serverVersion: "test",
  roles: ["member"],
  claimed: true,
  hostedDomain: "fernhill.test",
  canClaim: false,
  googleAuthEnabled: true,
  claimDomain: "",
  pictureUrl: "",
};

/** Where says the address, so a test can see a row action leave the chat it removed. */
function Where() {
  const { pathname, search } = useLocation();
  return <p data-testid="where">{pathname + search}</p>;
}

/** Opened stands in for the chat screen: it tells the shell which chat its stream described. */
function Opened({ chat }: { chat?: Chat }) {
  const { setViewing } = useShell();
  return (
    <button type="button" onClick={() => setViewing(chat)}>
      stream says
    </button>
  );
}

const onNavigate = vi.fn();

function mount(path = "/", opts: { viewer?: Viewer | undefined; query?: string; opened?: Chat } = {}) {
  // `viewer: undefined` is nobody signed in yet, which is not the same as leaving it out.
  const viewer = "viewer" in opts ? opts.viewer : member;
  const { query, opened } = opts;
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <ViewerContext.Provider value={viewer}>
      <QueryClientProvider client={qc}>
        <ToastHost>
          <ShellStateProvider>
            <MemoryRouter initialEntries={[path]}>
              <Opened chat={opened} />
              <SidebarChats query={query} onNavigate={onNavigate} />
              <Where />
            </MemoryRouter>
          </ShellStateProvider>
        </ToastHost>
      </QueryClientProvider>
    </ViewerContext.Provider>,
  );
}

const lists = (...chats: Chat[]) => listChats.mockResolvedValue({ chats, nextCursor: "" });
const rows = () => screen.getAllByTestId("chat-row");
const rowOf = (title: string) => {
  const found = rows().find((a) => a.textContent?.includes(title));
  if (!found) throw new Error(`no row for ${title}`);
  return found;
};
const openActions = async (title = "August numbers") =>
  userEvent.click(await screen.findByRole("button", { name: `Actions for ${title}` }));

describe("SidebarChats", () => {
  beforeEach(() => {
    for (const f of [listChats, renameChat, deleteChat, leaveChat, setChatRailHidden, setChatWatched, listChatMessages, onNavigate]) {
      f.mockReset();
    }
    lists();
  });

  describe("the list", () => {
    it("keeps the chats had here apart from the ones apps and routines bring, each newest first", async () => {
      lists(
        row("c_web_old", 50, { title: "Refund policy wording" }),
        row("c_pr", 10, { title: "#349: Round tax per line item", origin: "github", login: "" }),
        row("c_routine", 30, { title: "Morning order triage", routineId: "rtn_1", login: "" }),
        row("c_slack", 5, { title: "Low-stock alerts are noisy", origin: "slack", channel: "ops", login: "" }),
        row("c_scout", 20, { title: "Supplier price list", personalityId: "pers_scout", personalityDisplay: "Scout" }),
        row("c_web_new", 1, { title: "Checkout tests failing" }),
      );
      mount();
      await screen.findByText("Checkout tests failing");
      expect(rows().map((a) => a.getAttribute("href"))).toEqual([
        "/agent/chat/c_web_new",
        "/agent/chat/a/pers_scout/c_scout",
        "/agent/chat/c_web_old",
        "/agent/chat/c_slack",
        "/agent/chat/c_pr",
        "/agent/chat/c_routine",
      ]);
      const apps = screen.getByRole("region", { name: "Apps and routines" });
      expect(within(apps).getAllByTestId("chat-row")).toHaveLength(3);
      expect(within(screen.getByTestId("chat-list")).getAllByTestId("chat-row")).toHaveLength(3);
      // Two lists and no more: no heading per source, and nothing to fold or page through.
      expect(screen.getByRole("heading", { name: "Chats" })).toBeInTheDocument();
      expect(screen.queryByTestId("chat-origin-web")).toBeNull();
      expect(screen.queryByRole("radiogroup")).toBeNull();
      expect(listChats).toHaveBeenCalledWith({ page: { limit: 200, cursor: "" } });
      expect(listChats).not.toHaveBeenCalledWith(expect.objectContaining({ section: "workspace" }));
    });

    it("orders a chat nobody has spoken in by when it was made", async () => {
      lists(
        row("c_spoken", 10, { title: "Spoken in" }),
        create(ChatSchema, { id: "c_new", title: "Just made", createdAt: ago(2), myRole: "owner", accessReason: "owner" }),
      );
      mount();
      await screen.findByText("Just made");
      expect(rows().map((a) => a.textContent)).toEqual(["Just made", "Spoken in"]);
    });

    it("does not let a busy app push the viewer's own chats out", async () => {
      lists(
        ...Array.from({ length: 30 }, (_, i) => row(`c_pr${i}`, i + 1, { title: `#${i}: Bump`, origin: "github", login: "" })),
        row("c_mine", 500, { title: "Refund policy wording" }),
      );
      mount();
      await screen.findByText("Refund policy wording");
      expect(within(screen.getByTestId("chat-list")).getAllByTestId("chat-row")).toHaveLength(1);
      expect(within(screen.getByTestId("chat-list-apps")).getAllByTestId("chat-row")).toHaveLength(6);
    });

    it("has no second list without a chat for it, and says so when only the first is empty", async () => {
      lists(august);
      const only = mount();
      await screen.findByText("August numbers");
      expect(screen.queryByRole("region", { name: "Apps and routines" })).toBeNull();
      only.unmount();

      lists(ticket);
      mount();
      expect(await screen.findByText(/No chats yet/)).toBeInTheDocument();
      expect(within(screen.getByTestId("chat-list-apps")).getAllByTestId("chat-row")).toHaveLength(1);
    });

    it("stops at six and leaves the rest to All chats", async () => {
      lists(...Array.from({ length: 16 }, (_, i) => row(`c_${i}`, i + 1, { title: `Chat ${i}` })));
      mount();
      await screen.findByText("Chat 0");
      expect(rows()).toHaveLength(6);
      expect(rows().at(-1)).toHaveTextContent("Chat 5");
      expect(screen.queryByText("Chat 6")).toBeNull();
    });

    it("always shows the open chat, however old it is", async () => {
      lists(...Array.from({ length: 16 }, (_, i) => row(`c_${i}`, i + 1, { title: `Chat ${i}` })));
      mount("/agent/chat/c_14");
      await screen.findByText("Chat 0");
      expect(rows()).toHaveLength(7);
      expect(rows().at(-1)).toHaveTextContent("Chat 14");
      expect(rows().at(-1)).toHaveAttribute("aria-current", "page");
    });

    it("leaves out a chat the workspace shares that the viewer has not opened", async () => {
      lists(august, row("c_ws", 0, { title: "Everyone", login: "alice", myRole: "viewer", accessReason: "workspace" }));
      mount();
      await screen.findByText("August numbers");
      expect(screen.queryByText("Everyone")).toBeNull();
      expect(rows()).toHaveLength(1);
    });

    it("links to All chats last, and a new chat starts on Home", async () => {
      lists(august, row("c_gh", 5, { title: "#42: Fix login", origin: "github" }));
      mount();
      await screen.findByText("August numbers");
      const all = screen.getByRole("link", { name: /All chats/ });
      expect(all).toHaveAttribute("href", "/agent/chats");
      expect(all).not.toHaveAttribute("aria-current");
      // It comes after both lists.
      expect(all.compareDocumentPosition(screen.getByTestId("chat-list")) & Node.DOCUMENT_POSITION_PRECEDING).toBeTruthy();
      expect(all.compareDocumentPosition(screen.getByTestId("chat-list-apps")) & Node.DOCUMENT_POSITION_PRECEDING).toBeTruthy();
      expect(screen.getByRole("link", { name: "New chat" })).toHaveAttribute("href", "/");
      expect(screen.getByTestId("chat-new")).toHaveAttribute("href", "/");
    });

    it("marks All chats as where the viewer is on that page, and no row", async () => {
      lists(august);
      mount("/agent/chats");
      await screen.findByText("August numbers");
      expect(screen.getByTestId("chat-all")).toHaveAttribute("aria-current", "page");
      expect(rows()[0]).not.toHaveAttribute("aria-current");
    });

    it("marks the open chat, at a personal assistant's address too", async () => {
      lists(august, row("c_scout", 3, { title: "Supplier price list", personalityId: "pers_scout", personalityDisplay: "Scout" }));
      const house = mount("/agent/chat/chat_01abc");
      await screen.findByText("August numbers");
      expect(rowOf("August numbers")).toHaveAttribute("aria-current", "page");
      expect(rowOf("Supplier price list")).not.toHaveAttribute("aria-current");
      house.unmount();

      mount("/agent/chat/a/pers_scout/c_scout");
      await screen.findByText("Supplier price list");
      expect(rowOf("Supplier price list")).toHaveAttribute("href", "/agent/chat/a/pers_scout/c_scout");
      expect(rowOf("Supplier price list")).toHaveAttribute("aria-current", "page");
      expect(rowOf("August numbers")).not.toHaveAttribute("aria-current");
    });

    it("tells the sidebar when a row or a link is followed", async () => {
      lists(august);
      mount();
      await userEvent.click(await screen.findByText("August numbers"));
      expect(onNavigate).toHaveBeenCalledTimes(1);
      expect(screen.getByTestId("where")).toHaveTextContent("/agent/chat/chat_01abc");
      await userEvent.click(screen.getByTestId("chat-all"));
      expect(onNavigate).toHaveBeenCalledTimes(2);
      expect(screen.getByTestId("where")).toHaveTextContent("/agent/chats");
      await userEvent.click(screen.getByTestId("chat-new"));
      expect(onNavigate).toHaveBeenCalledTimes(3);
      expect(screen.getByTestId("where").textContent).toBe("/");
    });

    it("invites a first chat when there are none", async () => {
      mount();
      expect(await screen.findByText(/No chats yet\. Start one from Home/)).toBeInTheDocument();
      expect(screen.queryAllByTestId("chat-row")).toHaveLength(0);
      expect(screen.getByTestId("chat-all")).toHaveAttribute("href", "/agent/chats");
    });

    it("says so when the list cannot be read, and keeps its links", async () => {
      listChats.mockRejectedValue(new ConnectError("podium-agent is not reachable", Code.Unavailable));
      mount();
      expect(await screen.findByText("Your chats could not be read.")).toBeInTheDocument();
      expect(screen.getByTestId("chat-new")).toBeInTheDocument();
      expect(screen.getByTestId("chat-all")).toBeInTheDocument();
    });

    it("is not drawn, and asks for nothing, without the agent or without chat", async () => {
      lists(august);
      const off = mount("/", { viewer: { ...member, agentEnabled: false } });
      expect(screen.queryByRole("heading", { name: "Chats" })).toBeNull();
      expect(screen.queryByTestId("chat-list")).toBeNull();
      off.unmount();

      const narrow = mount("/", { viewer: { ...member, permissions: { chat: "none", tasks: "view" } } });
      expect(screen.queryByRole("heading", { name: "Chats" })).toBeNull();
      expect(screen.queryByTestId("chat-new")).toBeNull();
      narrow.unmount();

      // Nobody signed in yet is nobody to list chats for.
      mount("/", { viewer: undefined });
      expect(screen.queryByTestId("chat-list")).toBeNull();
      expect(listChats).not.toHaveBeenCalled();
    });
  });

  describe("a row", () => {
    it("carries a mark for where the chat lives, and none for the web", async () => {
      lists(
        august,
        row("c_slack", 2, { title: "Late parcels", origin: "slack", channel: "support", startedBy: "carol", login: "" }),
        row("c_pr", 3, { title: "#349: Round tax per line item", origin: "github", login: "" }),
        row("c_routine", 4, { title: "Morning order triage", routineId: "rtn_1", login: "" }),
        ticket,
      );
      mount();
      await screen.findByText("August numbers");
      expect(within(rowOf("August numbers")).queryByTestId("chat-row-mark")).toBeNull();
      expect(within(rowOf("Late parcels")).getByTestId("chat-row-mark")).toHaveAccessibleName("From Slack");
      expect(within(rowOf("Round tax")).getByTestId("chat-row-mark")).toHaveAccessibleName("From GitHub");
      expect(within(rowOf("Morning order triage")).getByTestId("chat-row-mark")).toHaveAccessibleName("From Routine");
      expect(within(rowOf("Login is flaky")).getByTestId("chat-row-mark")).toHaveAccessibleName("From Linear");
    });

    it("leads with the repository and number, the channel, or the ticket", async () => {
      lists(
        row("c_pr", 3, {
          title: "#349: Round tax per line item",
          origin: "github",
          login: "",
          surfaces: [{ kind: "github", label: "fernhill/storefront#349" }],
        }),
        row("c_slack", 4, { title: "Late parcels", origin: "slack", channel: "support", login: "" }),
        ticket,
      );
      mount();
      await screen.findByText("storefront #349");
      expect(rowOf("Round tax")).toHaveTextContent("storefront #349 · Round tax per line item");
      expect(rowOf("Late parcels")).toHaveTextContent("#support · Late parcels");
      // The ticket is named after the issue, not after the chat's stored title.
      expect(rowOf("Login is flaky")).toHaveTextContent("EME-6 · Login is flaky");
    });

    it("reads a conversation ahead once the pointer rests on its row, and once only", async () => {
      listChatMessages.mockResolvedValue({ messages: [], hasMore: false });
      lists(august, row("c_2", 5, { title: "Another" }));
      mount();
      await screen.findByText("August numbers");
      // Passing over a row is not aiming at it.
      fireEvent.pointerEnter(rowOf("Another"));
      fireEvent.pointerLeave(rowOf("Another"));
      fireEvent.pointerEnter(rowOf("August numbers"));
      await waitFor(() =>
        expect(listChatMessages).toHaveBeenCalledWith({ chatId: "chat_01abc", beforeSeq: 0n, limit: 100 }),
      );
      fireEvent.pointerDown(rowOf("August numbers"));
      await new Promise((r) => setTimeout(r, 100));
      expect(listChatMessages).toHaveBeenCalledTimes(1);
    });

    it("names an untitled chat", async () => {
      lists(row("c_blank", 1, { title: "" }));
      mount();
      expect(await screen.findByText("Untitled chat")).toBeInTheDocument();
      expect(screen.getByRole("button", { name: "Actions for Untitled chat" })).toBeInTheDocument();
    });

    it("says whose assistant a chat is with, and that it is shared", async () => {
      lists(
        august,
        row("c_scout", 2, { title: "Supplier price list", personalityId: "pers_scout", personalityDisplay: "Scout" }),
        row("c_edit", 3, { title: "Edits", login: "alice", myRole: "editor", accessReason: "shared", sharedBy: "alice", sharedWithMe: true }),
        row("c_view", 4, { title: "Views", login: "alice", myRole: "viewer", accessReason: "shared", sharedBy: "link", sharedWithMe: true }),
        row("c_old", 5, { title: "Older server", login: "bob", myRole: "", accessReason: "", sharedWithMe: true }),
      );
      mount();
      await screen.findByText("August numbers");
      expect(within(rowOf("Supplier price list")).getByTestId("chat-row-assistant")).toHaveTextContent("Scout");
      expect(within(rowOf("August numbers")).queryByTestId("chat-row-assistant")).toBeNull();
      expect(within(rowOf("August numbers")).queryByTestId("chat-row-shared")).toBeNull();
      expect(within(rowOf("Edits")).getByTestId("chat-row-shared")).toHaveAccessibleName("Shared by alice");
      expect(within(rowOf("Views")).getByTestId("chat-row-shared")).toHaveAccessibleName(
        "Opened from a link · view only",
      );
      expect(within(rowOf("Older server")).getByTestId("chat-row-shared")).toHaveAccessibleName("shared by bob");
    });

    it("keeps an assistant's name to who it is, with the whole name on the mark", async () => {
      lists(row("c_ledger", 1, { title: "March invoices", personalityId: "pers_ledger", personalityDisplay: "Ledger — Finance reviewer" }));
      mount();
      await screen.findByText("March invoices");
      const who = screen.getByTestId("chat-row-assistant");
      expect(who.textContent).toBe("Ledger");
      expect(who).toHaveAttribute("title", "Ledger — Finance reviewer");
    });

    it("marks what is unread, except in the chat that is open", async () => {
      lists(
        row("c_a", 1, { title: "Mine", unreadCount: 2n }),
        row("c_b", 2, { title: "Busy", unreadCount: 250n }),
        row("c_c", 3, { title: "Read" }),
        row("c_open", 4, { title: "Open", unreadCount: 7n }),
      );
      mount("/agent/chat/c_open");
      await screen.findByText("Mine");
      expect(screen.getAllByTestId("chat-row-unread")).toHaveLength(2);
      expect(within(rowOf("Mine")).getByTestId("chat-row-unread")).toHaveAccessibleName("2 unread");
      expect(within(rowOf("Busy")).getByTestId("chat-row-unread")).toHaveAccessibleName("99+ unread");
      expect(within(rowOf("Open")).queryByTestId("chat-row-unread")).toBeNull();
    });

    it("stays marked running while a delegated task outlives the turn", async () => {
      lists(
        row("c_turn", 1, { title: "Answering", turnRunning: true }),
        row("c_task", 2, { title: "Delegated", turnRunning: false, taskRunning: true }),
        row("c_idle", 3, { title: "Idle" }),
      );
      mount();
      await screen.findByText("Answering");
      expect(within(rowOf("Answering")).getByRole("img", { name: "Running" })).toBeInTheDocument();
      expect(within(rowOf("Delegated")).getByRole("img", { name: "Running" })).toBeInTheDocument();
      expect(within(rowOf("Idle")).queryByRole("img", { name: "Running" })).toBeNull();
    });

    it("says the rest when it is pointed at: where, who started it, and the last thing said", async () => {
      lists(row("c_slack", 2, { title: "Late parcels", origin: "slack", channel: "support", startedBy: "carol", login: "", preview: "Where is order 1042?" }));
      mount();
      const link = await screen.findByText(/Late parcels/);
      // The row itself is one line: the preview is not in it.
      expect(screen.getByTestId("chat-list-apps")).not.toHaveTextContent("Where is order 1042?");
      await userEvent.hover(link);
      const tip = await screen.findByRole("tooltip");
      expect(tip).toHaveTextContent("Slack · #support · started by carol");
      expect(tip).toHaveTextContent("Where is order 1042?");
    });
  });

  describe("the row's menu", () => {
    it("offers each role its own actions", async () => {
      lists(
        row("c_mine", 1, { title: "Mine", login: "sam@fernhill.test", myRole: "owner" }),
        row("c_edit", 2, { title: "Edits", login: "alice", myRole: "editor", accessReason: "shared", sharedBy: "alice", sharedWithMe: true }),
        row("c_view", 3, { title: "Views", login: "alice", myRole: "viewer", accessReason: "shared", sharedBy: "link", sharedWithMe: true }),
        row("c_foreign", 4, { title: "Somebody's", login: "alice", myRole: "", accessReason: "" }),
        row("c_mirror", 5, { title: "Mirrored", origin: "slack", login: "", myRole: "" }),
      );
      const user = userEvent.setup();
      mount();
      await screen.findByText("Mine");

      await user.click(screen.getByRole("button", { name: "Actions for Mine" }));
      expect(screen.getByTestId("chat-rename")).toBeInTheDocument();
      expect(screen.getByTestId("chat-delete")).toBeInTheDocument();
      expect(screen.queryByTestId("chat-leave")).toBeNull();
      expect(screen.queryByTestId("chat-hide")).toBeNull();
      expect(screen.queryByTestId("chat-unwatch")).toBeNull();
      await user.keyboard("{Escape}");

      await user.click(screen.getByRole("button", { name: "Actions for Edits" }));
      expect(screen.getByTestId("chat-rename")).toBeInTheDocument();
      expect(screen.getByTestId("chat-leave")).toBeInTheDocument();
      expect(screen.queryByTestId("chat-delete")).toBeNull();
      await user.keyboard("{Escape}");

      await user.click(screen.getByRole("button", { name: "Actions for Views" }));
      expect(screen.queryByTestId("chat-rename")).toBeNull();
      expect(screen.queryByTestId("chat-delete")).toBeNull();
      expect(screen.getByTestId("chat-leave")).toBeInTheDocument();
      await user.keyboard("{Escape}");

      // An older server says no role: somebody else's web chat is read-only, and a mirrored
      // thread, which has no login, keeps its rename and delete.
      expect(screen.queryByRole("button", { name: "Actions for Somebody's" })).toBeNull();
      await user.click(screen.getByRole("button", { name: "Actions for Mirrored" }));
      expect(screen.getByTestId("chat-rename")).toBeInTheDocument();
      expect(screen.getByTestId("chat-delete")).toBeInTheDocument();
    });

    it("renames a chat", async () => {
      lists(august);
      renameChat.mockResolvedValue({ chat: { ...august, title: "Q3 forecast" } });
      mount();

      await openActions();
      await userEvent.click(await screen.findByRole("menuitem", { name: "Rename August numbers" }));
      const box = await screen.findByTestId("chat-title-input");
      expect(box).toHaveValue("August numbers");
      expect(box).toHaveAttribute("maxlength", "80");
      await userEvent.clear(box);
      lists(row("chat_01abc", 1, { title: "Q3 forecast" }));
      await userEvent.type(box, "Q3 forecast{Enter}");

      await waitFor(() =>
        expect(renameChat).toHaveBeenCalledWith({ chatId: "chat_01abc", title: "Q3 forecast" }),
      );
      await waitFor(() => expect(screen.queryByTestId("chat-title-input")).toBeNull());
      expect(await screen.findByText("Q3 forecast")).toBeInTheDocument();
    });

    it("renames on a double click too", async () => {
      lists(august);
      renameChat.mockResolvedValue({});
      mount();
      await userEvent.dblClick(await screen.findByText("August numbers"));
      const box = await screen.findByTestId("chat-title-input");
      await userEvent.clear(box);
      await userEvent.type(box, "  Padded  {Enter}");
      await waitFor(() => expect(renameChat).toHaveBeenCalledWith({ chatId: "chat_01abc", title: "Padded" }));
    });

    it("does not rename when the title is left empty or unchanged", async () => {
      lists(august);
      mount();

      await openActions();
      await userEvent.click(await screen.findByRole("menuitem", { name: "Rename August numbers" }));
      const box = await screen.findByTestId("chat-title-input");
      await userEvent.clear(box);
      await userEvent.type(box, "{Enter}");
      expect(renameChat).not.toHaveBeenCalled();

      await openActions();
      await userEvent.click(await screen.findByRole("menuitem", { name: "Rename August numbers" }));
      await userEvent.type(await screen.findByTestId("chat-title-input"), "{Enter}");
      expect(renameChat).not.toHaveBeenCalled();
    });

    it("cancels a rename with Escape", async () => {
      lists(august);
      mount();

      await openActions();
      await userEvent.click(await screen.findByRole("menuitem", { name: "Rename August numbers" }));
      await userEvent.type(await screen.findByTestId("chat-title-input"), "nope{Escape}");
      expect(screen.queryByTestId("chat-title-input")).toBeNull();
      expect(renameChat).not.toHaveBeenCalled();
      expect(await screen.findByTestId("chat-list")).toHaveTextContent("August numbers");
    });

    it("keeps the box open, with what was typed, when the rename is refused", async () => {
      lists(august);
      renameChat.mockRejectedValue(new ConnectError("title too long", Code.InvalidArgument));
      mount();
      await openActions();
      await userEvent.click(await screen.findByRole("menuitem", { name: "Rename August numbers" }));
      const box = await screen.findByTestId("chat-title-input");
      await userEvent.clear(box);
      await userEvent.type(box, "Q3 forecast{Enter}");
      expect(await screen.findByRole("status")).toHaveTextContent("title too long");
      expect(screen.getByTestId("chat-title-input")).toHaveValue("Q3 forecast");
    });

    it("asks before deleting, and the chat goes when it is confirmed", async () => {
      lists(august);
      deleteChat.mockResolvedValue({});
      mount();
      await openActions();
      await userEvent.click(await screen.findByTestId("chat-delete"));

      expect(screen.getByText("Delete August numbers?")).toBeInTheDocument();
      expect(screen.getByText(/The conversation goes with it/)).toBeInTheDocument();
      expect(screen.queryByText(/A task is running in this chat/)).toBeNull();
      expect(deleteChat).not.toHaveBeenCalled();

      lists();
      await userEvent.click(screen.getByTestId("chat-delete-confirm"));

      await waitFor(() => expect(deleteChat).toHaveBeenCalledWith({ chatId: "chat_01abc" }));
      expect(await screen.findByRole("status")).toHaveTextContent("August numbers deleted.");
      await waitFor(() => expect(screen.getByTestId("chat-list")).not.toHaveTextContent("August numbers"));
      // It was not the open chat: the viewer stays where they were.
      expect(screen.getByTestId("where").textContent).toBe("/");
    });

    it("marks a chat that joins the list after it was first read, and none that were there", async () => {
      lists(august, row("c_other", 5, { title: "Another" }));
      deleteChat.mockResolvedValue({});
      mount();
      await screen.findByText("August numbers");
      expect(screen.getByTestId("chat-list").querySelectorAll("[data-arrived]")).toHaveLength(0);

      // Deleting one re-reads the list, and by then a chat has been started elsewhere.
      await openActions("Another");
      await userEvent.click(await screen.findByTestId("chat-delete"));
      lists(row("c_fresh", 0, { title: "Just started" }), august);
      await userEvent.click(screen.getByTestId("chat-delete-confirm"));
      const fresh = await screen.findByText("Just started");
      expect(fresh.closest("li")).toHaveAttribute("data-arrived");
      expect(screen.getByText("August numbers").closest("li")).not.toHaveAttribute("data-arrived");
    });

    it("plays a new chat's entrance once", async () => {
      lists(august);
      deleteChat.mockResolvedValue({});
      mount();
      await openActions();
      await userEvent.click(await screen.findByTestId("chat-delete"));
      lists(row("c_fresh", 0, { title: "Just started" }));
      await userEvent.click(screen.getByTestId("chat-delete-confirm"));
      const fresh = (await screen.findByText("Just started")).closest("li");
      expect(fresh).toHaveAttribute("data-arrived");
      fireEvent.animationEnd(fresh as HTMLElement);
      expect(fresh).not.toHaveAttribute("data-arrived");
    });

    it("gives the keyboard back to the row after Escape, a declined delete and a rename", async () => {
      lists(august);
      const user = userEvent.setup();
      mount();
      await screen.findByText("August numbers");
      const actions = () => screen.getByRole("button", { name: "Actions for August numbers" });
      actions().focus();
      await user.keyboard("{Enter}");
      await screen.findByTestId("chat-delete");
      await user.keyboard("{Escape}");
      await waitFor(() => expect(actions()).toHaveFocus());

      await user.click(actions());
      await user.click(await screen.findByTestId("chat-delete"));
      await user.click(await screen.findByRole("button", { name: "Keep" }));
      await waitFor(() => expect(actions()).toHaveFocus());

      await user.click(actions());
      await user.click(await screen.findByTestId("chat-rename"));
      expect(await screen.findByTestId("chat-title-input")).toHaveFocus();
      await user.keyboard("{Escape}");
      await waitFor(() => expect(actions()).toHaveFocus());
    });

    it("keeps the typed title and the keyboard when the server refuses it", async () => {
      lists(august);
      renameChat.mockRejectedValue(new ConnectError("no", Code.Unavailable));
      const user = userEvent.setup();
      mount();
      await openActions();
      await user.click(await screen.findByTestId("chat-rename"));
      const box = await screen.findByTestId("chat-title-input");
      await user.clear(box);
      await user.type(box, "Q3 forecast{Enter}");
      await waitFor(() => expect(box).not.toHaveAttribute("readonly"));
      expect(renameChat).toHaveBeenCalledTimes(1);
      expect(box).toHaveValue("Q3 forecast");
      expect(box).toHaveFocus();
    });

    it("keeps the chat when the confirm is declined", async () => {
      lists(august);
      mount();
      await openActions();
      await userEvent.click(await screen.findByTestId("chat-delete"));
      await userEvent.click(screen.getByRole("button", { name: "Keep" }));

      expect(deleteChat).not.toHaveBeenCalled();
      expect(screen.queryByText(/The conversation goes with it/)).toBeNull();
      expect(screen.getByTestId("chat-list")).toHaveTextContent("August numbers");
    });

    it("warns that a running task will be stopped, and only then deletes", async () => {
      lists(row("chat_01abc", 1, { title: "August numbers", turnRunning: true }));
      deleteChat.mockResolvedValue({});
      mount();
      await openActions();
      await userEvent.click(await screen.findByTestId("chat-delete"));

      expect(screen.getByText("Stop the task and delete August numbers?")).toBeInTheDocument();
      expect(screen.getByText(/A task is running in this chat/)).toBeInTheDocument();
      expect(screen.getByTestId("chat-delete-confirm")).toHaveTextContent("Stop and delete");
      expect(deleteChat).not.toHaveBeenCalled();

      await userEvent.click(screen.getByRole("button", { name: "Keep" }));
      expect(deleteChat).not.toHaveBeenCalled();
      expect(screen.getByTestId("chat-list")).toHaveTextContent("August numbers");

      await openActions();
      await userEvent.click(await screen.findByTestId("chat-delete"));
      lists();
      await userEvent.click(screen.getByTestId("chat-delete-confirm"));

      await waitFor(() => expect(deleteChat).toHaveBeenCalledWith({ chatId: "chat_01abc" }));
      expect(await screen.findByRole("status")).toHaveTextContent("August numbers deleted.");
    });

    it("warns the same way for a delegated task that outlived its turn", async () => {
      lists(row("chat_01abc", 1, { title: "August numbers", turnRunning: false, taskRunning: true }));
      mount();
      await openActions();
      await userEvent.click(await screen.findByTestId("chat-delete"));
      expect(screen.getByText(/A task is running in this chat/)).toBeInTheDocument();
    });

    it("says why a delete was refused and keeps the chat", async () => {
      lists(august);
      deleteChat.mockRejectedValue(new ConnectError("the node did not stop the task", Code.Internal));
      mount();
      await openActions();
      await userEvent.click(await screen.findByTestId("chat-delete"));
      await userEvent.click(screen.getByTestId("chat-delete-confirm"));
      // The confirm stays open over the page, so the toast is outside what the dialog exposes.
      expect(await screen.findByRole("status", { hidden: true })).toHaveTextContent("the node did not stop the task");
      expect(screen.getByText("Delete August numbers?")).toBeInTheDocument();
      expect(screen.getByTestId("chat-list")).toHaveTextContent("August numbers");
    });

    it("goes Home when the open chat is deleted", async () => {
      lists(august, row("c_other", 5, { title: "Another" }));
      deleteChat.mockResolvedValue({});
      mount("/agent/chat/chat_01abc");
      await openActions();
      await userEvent.click(await screen.findByTestId("chat-delete"));
      lists(row("c_other", 5, { title: "Another" }));
      await userEvent.click(screen.getByTestId("chat-delete-confirm"));
      await waitFor(() => expect(screen.getByTestId("where").textContent).toBe("/"));
    });

    it("stays on the open chat when another one is deleted", async () => {
      lists(august, row("c_other", 5, { title: "Another" }));
      deleteChat.mockResolvedValue({});
      mount("/agent/chat/c_other");
      await openActions();
      await userEvent.click(await screen.findByTestId("chat-delete"));
      lists(row("c_other", 5, { title: "Another" }));
      await userEvent.click(screen.getByTestId("chat-delete-confirm"));
      await waitFor(() => expect(screen.getByTestId("chat-list")).not.toHaveTextContent("August numbers"));
      expect(screen.getByTestId("where")).toHaveTextContent("/agent/chat/c_other");
    });

    it("leaves somebody else's chat at once, and goes Home when it was the open one", async () => {
      const views = row("c_view", 3, { title: "Views", login: "alice", myRole: "viewer", accessReason: "shared", sharedBy: "link", sharedWithMe: true });
      lists(august, views);
      leaveChat.mockResolvedValue({});
      mount("/agent/chat/c_view");
      await openActions("Views");
      lists(august);
      await userEvent.click(await screen.findByTestId("chat-leave"));
      await waitFor(() => expect(leaveChat).toHaveBeenCalledWith({ chatId: "c_view" }));
      // Nothing to confirm: speaking in it again brings them back.
      expect(screen.queryByRole("dialog")).toBeNull();
      expect(await screen.findByRole("status")).toHaveTextContent("You left Views.");
      await waitFor(() => expect(screen.getByTestId("where").textContent).toBe("/"));
      await waitFor(() => expect(screen.getByTestId("chat-list")).not.toHaveTextContent("Views"));
    });

    it("offers a ticket Hide, not Rename, Leave or Delete, and hides it", async () => {
      lists(august, ticket);
      setChatRailHidden.mockResolvedValue({});
      const user = userEvent.setup();
      mount("/agent/chat/c_eme6");
      await screen.findByText(/Login is flaky/);
      await user.click(screen.getByRole("button", { name: "Actions for EME-6 Login is flaky" }));
      expect(screen.queryByTestId("chat-rename")).toBeNull();
      expect(screen.queryByTestId("chat-leave")).toBeNull();
      expect(screen.queryByTestId("chat-delete")).toBeNull();
      lists(august);
      await user.click(screen.getByTestId("chat-hide"));
      await waitFor(() => expect(setChatRailHidden).toHaveBeenCalledWith({ chatId: "c_eme6", hidden: true }));
      expect(await screen.findByRole("status")).toHaveTextContent(
        "EME-6 is hidden until something new is said in it.",
      );
      // It was the open chat, and it is not in the list any more.
      await waitFor(() => expect(screen.getByTestId("where").textContent).toBe("/"));
    });

    it("does not rename a ticket on a double click", async () => {
      lists(ticket);
      mount();
      await userEvent.dblClick(await screen.findByText(/Login is flaky/));
      expect(screen.queryByTestId("chat-title-input")).toBeNull();
    });

    it("takes a watched chat out with Unwatch, and stays on it", async () => {
      const watched = row("c_routine", 2, { title: "Fix failing CI", login: "", myRole: "viewer", accessReason: "", routineId: "rtn_1", watched: true });
      lists(august, watched);
      setChatWatched.mockResolvedValue({});
      mount("/agent/chat/c_routine");
      await openActions("Fix failing CI");
      lists(august);
      await userEvent.click(await screen.findByTestId("chat-unwatch"));
      await waitFor(() => expect(setChatWatched).toHaveBeenCalledWith({ chatId: "c_routine", watched: false }));
      expect(await screen.findByRole("status")).toHaveTextContent("Fix failing CI is no longer watched.");
      await waitFor(() => expect(screen.getByTestId("chat-list")).not.toHaveTextContent("Fix failing CI"));
      // Unwatching only takes it off the list: the viewer may still read it.
      expect(screen.getByTestId("where")).toHaveTextContent("/agent/chat/c_routine");
    });
  });

  describe("the Viewing entry", () => {
    const routineChat = row("c_routine", 2, { title: "Fix failing CI", login: "", myRole: "viewer", accessReason: "", routineId: "rtn_1" });

    it("says where the viewer is when the open chat is not one of theirs", async () => {
      lists(august);
      mount("/agent/chat/c_routine", { opened: routineChat });
      await screen.findByText("August numbers");
      // Nothing to say until the conversation has described itself.
      expect(screen.queryByTestId("chat-viewing")).toBeNull();
      await userEvent.click(screen.getByRole("button", { name: "stream says" }));
      const viewing = await screen.findByTestId("chat-viewing");
      expect(viewing).toHaveTextContent("Viewing");
      expect(viewing).toHaveTextContent("Fix failing CI");
      expect(within(viewing).getByTestId("chat-viewing-kind")).toHaveTextContent("Routine");
      // It heads the list, above the viewer's own chats.
      expect(viewing.compareDocumentPosition(rowOf("August numbers")) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    });

    it("does not show one for a chat the list already has", async () => {
      lists(august);
      mount("/agent/chat/chat_01abc", { opened: august });
      await screen.findByText("August numbers");
      await userEvent.click(screen.getByRole("button", { name: "stream says" }));
      expect(screen.queryByTestId("chat-viewing")).toBeNull();
    });

    it("shows one for a chat the workspace shares, which is in no list of the viewer's", async () => {
      const ws = row("c_ws", 0, { title: "Everyone", login: "alice", myRole: "viewer", accessReason: "workspace" });
      lists(august, ws);
      mount("/agent/chat/c_ws", { opened: ws });
      await screen.findByText("August numbers");
      await userEvent.click(screen.getByRole("button", { name: "stream says" }));
      const viewing = await screen.findByTestId("chat-viewing");
      expect(viewing).toHaveTextContent("Everyone");
      expect(within(viewing).getByTestId("chat-viewing-kind")).toHaveTextContent("alice's chat");
    });

    it("ignores what the shell says about a chat that is not the open one", async () => {
      lists(august);
      mount("/agent/chats", { opened: routineChat });
      await screen.findByText("August numbers");
      await userEvent.click(screen.getByRole("button", { name: "stream says" }));
      expect(screen.queryByTestId("chat-viewing")).toBeNull();
    });
  });

  describe("searching", () => {
    const chats = [
      row("c_1", 1, { title: "Why were Tuesday's orders slow?" }),
      row("c_2", 2, { title: "Refund policy wording", preview: "Two orders were refunded twice" }),
      row("c_3", 3, { title: "Newsletter draft for March" }),
      row("c_4", 4, { title: "ORDERS export", origin: "slack", login: "" }),
    ];

    it("lists the chats whose title or last message match, newest first", async () => {
      lists(...chats);
      mount("/", { query: "orders" });
      await screen.findByText("Why were Tuesday's orders slow?");
      expect(rows().map((a) => a.getAttribute("href"))).toEqual([
        "/agent/chat/c_1",
        "/agent/chat/c_2",
        "/agent/chat/c_4",
      ]);
      expect(screen.queryByText("Newsletter draft for March")).toBeNull();
    });

    it("hands the search to All chats", async () => {
      lists(...chats);
      mount("/agent/chats", { query: "late parcels & refunds" });
      const all = await screen.findByRole("link", { name: /Search all chats/ });
      expect(all).toHaveAttribute("href", "/agent/chats?q=late%20parcels%20%26%20refunds");
      // It is a search, not the page the viewer is on.
      expect(all).not.toHaveAttribute("aria-current");
      expect(screen.queryByRole("link", { name: /^All chats/ })).toBeNull();
    });

    it("says when none of the viewer's chats match, and still offers the search", async () => {
      lists(...chats);
      mount("/", { query: "kelowna" });
      expect(await screen.findByText(/^None of your .*chats match\.$/)).toBeInTheDocument();
      expect(screen.queryAllByTestId("chat-row")).toHaveLength(0);
      expect(screen.getByTestId("chat-all")).toHaveAttribute("href", "/agent/chats?q=kelowna");
    });

    it("lists six matches and counts the rest", async () => {
      lists(...Array.from({ length: 9 }, (_, i) => row(`c_${i}`, i + 1, { title: `Order ${i}` })), row("c_x", 0, { title: "Unrelated" }));
      mount("/", { query: "order" });
      await screen.findByText("Order 0");
      expect(rows()).toHaveLength(6);
      expect(rows().at(-1)).toHaveTextContent("Order 5");
      expect(screen.getByTestId("chat-all")).toHaveTextContent("3 more");
    });

    it("finds an old chat the list itself would have left to All chats", async () => {
      lists(...Array.from({ length: 20 }, (_, i) => row(`c_${i}`, i + 1, { title: i === 19 ? "Kelowna order" : `Chat ${i}` })));
      mount("/", { query: "kelowna" });
      expect(await screen.findByText("Kelowna order")).toBeInTheDocument();
      expect(rows()).toHaveLength(1);
    });

    it("does not head the matches with the Viewing entry", async () => {
      const routineChat = row("c_routine", 2, { title: "Fix failing CI", login: "", myRole: "viewer", accessReason: "", routineId: "rtn_1" });
      lists(...chats);
      mount("/agent/chat/c_routine", { query: "orders", opened: routineChat });
      await screen.findByText("ORDERS export");
      await userEvent.click(screen.getByRole("button", { name: "stream says" }));
      expect(screen.queryByTestId("chat-viewing")).toBeNull();
    });
  });
});
