import { beforeEach, describe, expect, it, vi } from "vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter, Route, Routes, useLocation } from "react-router";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { create, type MessageInitShape } from "@bufbuild/protobuf";
import { timestampFromDate } from "@bufbuild/protobuf/wkt";
import { Code, ConnectError } from "@connectrpc/connect";
import { AGENT_UNREACHABLE } from "../../lib/client";
import {
  AssistantSchema,
  ChatLinearIssueSchema,
  ChatSchema,
  PersonalitySchema,
  type Chat,
} from "../../gen/podium/agent/v1/agent_pb";
import { IdentityKind } from "../../gen/podium/v1/identity_pb";
import { ViewerContext, type Viewer } from "../../lib/identity";
import { AllChats } from "./AllChats";

const listChats = vi.fn();
const listPersonalities = vi.fn();
const listPlaybooks = vi.fn();

vi.mock("../../lib/client", async () => {
  const actual = await vi.importActual<typeof import("../../lib/client")>("../../lib/client");
  return {
    ...actual,
    agent: {
      listChats: (...a: unknown[]) => listChats(...a),
      listPersonalities: (...a: unknown[]) => listPersonalities(...a),
      listPlaybooks: (...a: unknown[]) => listPlaybooks(...a),
    },
  };
});

function chat(id: string, minutesAgo: number, init: MessageInitShape<typeof ChatSchema> = {}): Chat {
  return create(ChatSchema, {
    id,
    title: id,
    lastMessageAt: timestampFromDate(new Date(Date.now() - minutesAgo * 60_000)),
    ...init,
  });
}

const OWN = [
  chat("chat_refund", 300, { title: "Refund policy wording", preview: "Draft the new wording" }),
  chat("chat_tests", 5, {
    title: "Checkout tests failing on dev",
    preview: "Updating the tax tests and opening a pull request.",
    turnRunning: true,
  }),
  chat("chat_ops", 40, { origin: "slack", channel: "ops", title: "#ops · Low-stock alerts are noisy" }),
  chat("chat_pr", 20, {
    origin: "github",
    title: "storefront #349 · Round tax per line item",
    unreadCount: 2n,
  }),
  chat("chat_digest", 60, { routineId: "rt_1", title: "Morning order digest" }),
  chat("chat_supplier", 90, {
    personalityId: "pers_scout",
    personalityDisplay: "Scout",
    title: "Supplier price list import",
  }),
  chat("chat_catalogue", 10, {
    accessReason: "shared",
    sharedBy: "Priya",
    myRole: "editor",
    title: "Spring catalogue copy",
    preview: "Can you check the pricing table before this goes out?",
  }),
];
const WORKSPACE = [
  chat("chat_cutoffs", 30, { accessReason: "workspace", title: "Holiday shipping cut-offs" }),
  // Opened since: it is in the viewer's own list too, and is shown once, from there.
  chat("chat_catalogue", 10, { accessReason: "workspace", title: "Spring catalogue copy" }),
];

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

function Where() {
  const { pathname, search } = useLocation();
  return <output data-testid="where">{pathname + search}</output>;
}

function mount(path = "/agent/chats", viewer: Viewer | undefined = member) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <ViewerContext.Provider value={viewer}>
      <QueryClientProvider client={qc}>
        <MemoryRouter initialEntries={[path]}>
          <Routes>
            <Route path="/agent/chats" element={<AllChats />} />
            <Route path="*" element={<p>elsewhere</p>} />
          </Routes>
          <Where />
        </MemoryRouter>
      </QueryClientProvider>
    </ViewerContext.Provider>,
  );
}

const titles = () =>
  screen.getAllByTestId("chats-row-link").map((a) => a.textContent);

describe("AllChats", () => {
  beforeEach(() => {
    listChats.mockReset();
    listPersonalities.mockReset();
    listPlaybooks.mockReset();
    listChats.mockImplementation((req: { section?: string }) =>
      Promise.resolve({ chats: req.section === "workspace" ? WORKSPACE : OWN }),
    );
    listPersonalities.mockResolvedValue({
      personalities: [create(PersonalitySchema, { id: "pers_scout", name: "scout", displayName: "Scout" })],
    });
    listPlaybooks.mockResolvedValue({ playbooks: [], assistant: create(AssistantSchema, { displayName: "Podium" }) });
  });

  it("lists the viewer's own chats across every assistant, newest first", async () => {
    mount();
    await screen.findAllByTestId("chats-row");
    expect(titles()).toEqual([
      "Checkout tests failing on dev",
      "storefront #349 · Round tax per line item",
      "#ops · Low-stock alerts are noisy",
      "Morning order digest",
      "Supplier price list import",
      "Refund policy wording",
    ]);
    // Every chat, whoever answers in it: not the rail's one-assistant read.
    expect(listChats).toHaveBeenCalledWith({ page: { limit: 500, cursor: "" } });
    expect(listChats).toHaveBeenCalledWith({ section: "workspace", page: { limit: 500, cursor: "" } });
    expect(screen.getByRole("table", { name: "Your chats, newest first" })).toBeInTheDocument();
  });

  it("reads the list to its end, so a chat past the first page is listed and can be searched", async () => {
    const older = chat("chat_old", 90, { title: "Kelowna courier dispute" });
    listChats.mockImplementation((req: { section?: string; page?: { cursor?: string } }) => {
      if (req.section === "workspace") return Promise.resolve({ chats: [], nextCursor: "" });
      return Promise.resolve(
        req.page?.cursor === "chat_x" ? { chats: [older], nextCursor: "" } : { chats: OWN, nextCursor: "chat_x" },
      );
    });
    mount();
    await screen.findAllByTestId("chats-row");
    expect(listChats).toHaveBeenCalledWith({ page: { limit: 500, cursor: "chat_x" } });
    expect(titles()).toContain("Kelowna courier dispute");
    expect(screen.queryByTestId("chats-partial")).not.toBeInTheDocument();
  });

  it("says so when the list is longer than it reads", async () => {
    let page = 0;
    listChats.mockImplementation((req: { section?: string }) =>
      Promise.resolve(
        req.section === "workspace"
          ? { chats: [], nextCursor: "" }
          : { chats: [chat(`chat_p${page++}`, page, { title: `Page ${page}` })], nextCursor: "more" },
      ),
    );
    mount();
    expect(await screen.findByTestId("chats-partial")).toHaveTextContent("Only the newest 10,000 chats are listed here.");
    // Twenty pages, then it stops asking.
    expect(listChats.mock.calls.filter(([req]) => !(req as { section?: string }).section)).toHaveLength(20);
  });

  it("says where each chat is from, who answers in it, and what is happening in it", async () => {
    mount();
    const rows = await screen.findAllByTestId("chats-row");
    const running = within(rows[0]!);
    expect(running.getByText("Web")).toBeInTheDocument();
    expect(running.getByText("Podium")).toBeInTheDocument();
    expect(running.getByText("Running")).toBeInTheDocument();
    expect(running.getByText("Updating the tax tests and opening a pull request.")).toBeInTheDocument();
    expect(running.getByText("5m ago")).toBeInTheDocument();

    const pr = within(rows[1]!);
    expect(pr.getByText("GitHub")).toBeInTheDocument();
    expect(pr.getByTestId("chats-row-unread")).toHaveTextContent("2 unread");
    expect(pr.getByTestId("chats-row-link")).toHaveClass("font-bold");

    expect(within(rows[3]!).getByText("Routine")).toBeInTheDocument();
    expect(within(rows[4]!).getByText("Scout")).toBeInTheDocument();
    expect(within(rows[5]!).queryByText("Running")).not.toBeInTheDocument();
    expect(within(rows[5]!).queryByTestId("chats-row-unread")).not.toBeInTheDocument();
  });

  it("links a row to its chat, under its assistant when that is a personal one", async () => {
    mount();
    await screen.findAllByTestId("chats-row");
    expect(screen.getByRole("link", { name: "Checkout tests failing on dev" })).toHaveAttribute(
      "href",
      "/agent/chat/chat_tests",
    );
    expect(screen.getByRole("link", { name: "Supplier price list import" })).toHaveAttribute(
      "href",
      "/agent/chat/a/pers_scout/chat_supplier",
    );
    expect(screen.getByTestId("chats-new")).toHaveAttribute("href", "/");
  });

  it("opens the chat from a click anywhere on its row", async () => {
    mount();
    const rows = await screen.findAllByTestId("chats-row");
    await userEvent.click(within(rows[4]!).getByText("Scout"));
    expect(screen.getByTestId("where")).toHaveTextContent("/agent/chat/a/pers_scout/chat_supplier");
    expect(screen.getByText("elsewhere")).toBeInTheDocument();
  });

  it("leads a ticket's row with its identifier", async () => {
    listChats.mockImplementation((req: { section?: string }) =>
      Promise.resolve({
        chats:
          req.section === "workspace"
            ? []
            : [
                chat("chat_eng", 1, {
                  origin: "linear",
                  title: "Checkout tax rounding",
                  linearIssue: create(ChatLinearIssueSchema, { identifier: "ENG-212", title: "Checkout tax rounding" }),
                }),
              ],
      }),
    );
    mount();
    const link = await screen.findByTestId("chats-row-link");
    expect(link).toHaveTextContent("ENG-212 · Checkout tax rounding");
    expect(within(screen.getByTestId("chats-row")).getByText("Linear")).toBeInTheDocument();
  });

  it("narrows to a source, with a count on every pill", async () => {
    mount();
    await screen.findAllByTestId("chats-row");
    const strip = within(screen.getByRole("radiogroup", { name: "Show chats from" }));
    expect(strip.getAllByRole("radio").map((r) => r.getAttribute("aria-label"))).toEqual([
      "All, 6 chats",
      "Web, 3 chats",
      "Routines, 1 chat",
      "Slack, 1 chat",
      "GitHub, 1 chat",
    ]);
    expect(strip.getByRole("radio", { name: "All, 6 chats" })).toBeChecked();

    await userEvent.click(strip.getByRole("radio", { name: "GitHub, 1 chat" }));
    expect(titles()).toEqual(["storefront #349 · Round tax per line item"]);
    expect(strip.getByRole("radio", { name: "GitHub, 1 chat" })).toBeChecked();
    expect(screen.getByTestId("where")).toHaveTextContent("/agent/chats?from=github");

    await userEvent.click(strip.getByRole("radio", { name: "All, 6 chats" }));
    expect(titles()).toHaveLength(6);
    expect(screen.getByTestId("where")).toHaveTextContent(/^\/agent\/chats$/);
  });

  it("narrows to what was shared with the viewer, and to the workspace's", async () => {
    mount();
    await screen.findAllByTestId("chats-row");
    await userEvent.click(screen.getByRole("button", { name: "Whose chats: Yours" }));
    const menu = within(await screen.findByRole("menu"));
    expect(menu.getByRole("menuitemradio", { name: /Yours/ })).toHaveTextContent("6 chats");
    expect(menu.getByRole("menuitemradio", { name: /Yours/ })).toBeChecked();
    expect(menu.getByRole("menuitemradio", { name: /Shared with you/ })).toHaveTextContent("1 chat");
    expect(menu.getByRole("menuitemradio", { name: /Workspace/ })).toHaveTextContent("1 chat");

    await userEvent.click(menu.getByRole("menuitemradio", { name: /Shared with you/ }));
    expect(titles()).toEqual(["Spring catalogue copy"]);
    expect(screen.getByTestId("chats-row")).toHaveTextContent("Shared by Priya");
    expect(screen.getByRole("button", { name: "Whose chats: Shared with you" })).toHaveTextContent("Shared with you");
    expect(screen.getByTestId("where")).toHaveTextContent("/agent/chats?whose=shared");
    expect(screen.getByRole("table", { name: "Shared with you, newest first" })).toBeInTheDocument();

    await userEvent.click(screen.getByRole("button", { name: "Whose chats: Shared with you" }));
    await userEvent.click(within(await screen.findByRole("menu")).getByRole("menuitemradio", { name: /Workspace/ }));
    // The chat that is in both lists is the viewer's own: the workspace lists only the other.
    expect(titles()).toEqual(["Holiday shipping cut-offs"]);
  });

  it("drops the source when the whose filter changes, so the new list is not emptied by it", async () => {
    mount("/agent/chats?from=github");
    await screen.findAllByTestId("chats-row");
    await userEvent.click(screen.getByRole("button", { name: "Whose chats: Yours" }));
    await userEvent.click(within(await screen.findByRole("menu")).getByRole("menuitemradio", { name: /Shared with you/ }));
    expect(screen.getByTestId("where")).toHaveTextContent(/^\/agent\/chats\?whose=shared$/);
    expect(titles()).toEqual(["Spring catalogue copy"]);
  });

  it("narrows to one assistant's chats", async () => {
    mount();
    await screen.findAllByTestId("chats-row");
    await userEvent.click(screen.getByRole("button", { name: "Assistant: all assistants" }));
    const menu = within(await screen.findByRole("menu"));
    expect(menu.getAllByRole("menuitemradio").map((i) => i.textContent)).toEqual(["All assistants", "Podium", "Scout"]);
    await userEvent.click(menu.getByRole("menuitemradio", { name: "Scout" }));
    expect(titles()).toEqual(["Supplier price list import"]);
    expect(screen.getByRole("button", { name: "Assistant: Scout" })).toBeInTheDocument();
    expect(screen.getByTestId("where")).toHaveTextContent("/agent/chats?assistant=pers_scout");

    await userEvent.click(screen.getByRole("button", { name: "Assistant: Scout" }));
    await userEvent.click(within(await screen.findByRole("menu")).getByRole("menuitemradio", { name: "Podium" }));
    expect(titles()).toHaveLength(5);
    expect(titles()).not.toContain("Supplier price list import");
    expect(screen.getByTestId("where")).toHaveTextContent("/agent/chats?assistant=house");
  });

  it("names the house assistant after the deployment", async () => {
    mount("/agent/chats", { ...member, deploymentName: "Fernhill AI" });
    const rows = await screen.findAllByTestId("chats-row");
    await waitFor(() => expect(within(rows[0]!).getByText("Fernhill AI")).toBeInTheDocument());
  });

  it("searches titles and previews", async () => {
    mount();
    await screen.findAllByTestId("chats-row");
    await userEvent.type(screen.getByRole("searchbox", { name: "Search chats" }), "tax");
    expect(titles()).toEqual(["Checkout tests failing on dev", "storefront #349 · Round tax per line item"]);
    expect(screen.getByTestId("where")).toHaveTextContent("/agent/chats?q=tax");
    // The pills keep their places and count what the search leaves.
    const strip = within(screen.getByRole("radiogroup", { name: "Show chats from" }));
    expect(strip.getByRole("radio", { name: "All, 2 chats" })).toBeInTheDocument();
    expect(strip.getByRole("radio", { name: "Slack, 0 chats" })).toBeInTheDocument();
  });

  it("keeps the caret where the search is edited", async () => {
    mount("/agent/chats?q=friday");
    await screen.findAllByTestId("chats-source-all");
    const box = screen.getByRole<HTMLInputElement>("searchbox", { name: "Search chats" });
    await userEvent.type(box, "black ", { initialSelectionStart: 0, initialSelectionEnd: 0 });
    expect(box).toHaveValue("black friday");
    expect(box.selectionStart).toBe(6);
    expect(screen.getByTestId("where")).toHaveTextContent("/agent/chats?q=black+friday");
  });

  it("keeps the source when the list already chosen is chosen again", async () => {
    mount("/agent/chats?from=slack");
    await screen.findAllByTestId("chats-row");
    await userEvent.click(screen.getByTestId("chats-whose"));
    await userEvent.click(screen.getByTestId("chats-whose-yours"));
    expect(screen.getByTestId("where")).toHaveTextContent("/agent/chats?from=slack");
  });

  it("restores every filter from the address", async () => {
    mount("/agent/chats?q=tax&from=web&assistant=house");
    await screen.findAllByTestId("chats-row");
    expect(titles()).toEqual(["Checkout tests failing on dev"]);
    expect(screen.getByRole("searchbox", { name: "Search chats" })).toHaveValue("tax");
    expect(screen.getByRole("radio", { name: "Web, 1 chat" })).toBeChecked();
    expect(screen.getByRole("button", { name: "Assistant: Podium" })).toBeInTheDocument();
  });

  it("restores the whose filter from the address", async () => {
    mount("/agent/chats?whose=workspace");
    await screen.findAllByTestId("chats-row");
    expect(titles()).toEqual(["Holiday shipping cut-offs"]);
    expect(screen.getByRole("button", { name: "Whose chats: Workspace" })).toBeInTheDocument();
  });

  it("says nothing matches, and clears the filters from there", async () => {
    mount("/agent/chats?q=zzz&from=slack");
    expect(await screen.findByText("No chats match.")).toBeInTheDocument();
    expect(screen.queryByRole("table")).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Clear filters" }));
    expect(titles()).toHaveLength(6);
    expect(screen.getByTestId("where")).toHaveTextContent(/^\/agent\/chats$/);
    expect(screen.getByRole("searchbox", { name: "Search chats" })).toHaveValue("");
  });

  it("invites a first chat when there are none", async () => {
    listChats.mockResolvedValue({ chats: [] });
    mount();
    expect(await screen.findByText("No chats yet.")).toBeInTheDocument();
    expect(screen.queryByText("No chats match.")).not.toBeInTheDocument();
    // Only All: there is no source to narrow to.
    expect(screen.getAllByRole("radio")).toHaveLength(1);
    const links = screen.getAllByRole("link", { name: "New chat" });
    expect(links.every((a) => a.getAttribute("href") === "/")).toBe(true);
  });

  it("says a list other than the viewer's own is empty, with the way back", async () => {
    listChats.mockImplementation((req: { section?: string }) =>
      Promise.resolve({ chats: req.section === "workspace" ? [] : OWN.filter((c) => c.accessReason === "") }),
    );
    mount("/agent/chats?whose=shared");
    expect(await screen.findByText("Nothing is shared with you.")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Show your chats" }));
    expect(titles()).toHaveLength(6);
  });

  it("says the workspace's list could not be read, not that it is empty", async () => {
    listChats.mockImplementation((req: { section?: string }) =>
      req.section === "workspace"
        ? Promise.reject(new ConnectError("boom", Code.Internal))
        : Promise.resolve({ chats: OWN }),
    );
    mount("/agent/chats?whose=workspace");
    expect(await screen.findByText("Could not read the workspace's chats")).toBeInTheDocument();
    expect(screen.queryByText("Nothing in the workspace to open.")).not.toBeInTheDocument();
  });

  it("waits out a conductor that is restarting", async () => {
    listChats.mockRejectedValue(new ConnectError(AGENT_UNREACHABLE, Code.Unavailable));
    mount();
    expect(await screen.findByText("Your chats could not be read")).toBeInTheDocument();
    expect(screen.queryByRole("table")).not.toBeInTheDocument();
  });

  it("says what went wrong when the list cannot be read", async () => {
    listChats.mockRejectedValue(new ConnectError("the store is closed", Code.Internal));
    mount();
    expect(await screen.findByText("Could not read your chats")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Try again" })).toBeInTheDocument();
  });

  it("is not offered to somebody whose roles leave chat out", async () => {
    mount("/agent/chats", { ...member, permissions: { chat: "none", tasks: "view" } });
    expect(await screen.findByText("Your roles do not include chat")).toBeInTheDocument();
    expect(listChats).not.toHaveBeenCalled();
  });
});
