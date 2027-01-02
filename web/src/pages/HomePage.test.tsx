import { beforeEach, describe, expect, it, vi } from "vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter, Route, Routes, useLocation } from "react-router";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { create, type MessageInitShape } from "@bufbuild/protobuf";
import { timestampFromDate } from "@bufbuild/protobuf/wkt";
import {
  AssistantSchema,
  PersonalitySchema,
  ReminderSchema,
  RoutineSchema,
} from "../gen/podium/agent/v1/agent_pb";
import { IdentityKind } from "../gen/podium/v1/identity_pb";
import { ToastHost } from "../components/Toast";
import { TooltipProvider } from "../components/ui/tooltip";
import { ViewerContext, type Viewer } from "../lib/identity";
import { resetNotificationsForTests, writeNotifications, type AppNotification } from "../lib/notifications";
import { catalogue } from "../test/agents";
import { HomePage } from "./HomePage";

const api = {
  listPersonalities: vi.fn(),
  listPlaybooks: vi.fn(),
  listAgents: vi.fn(),
  listReminders: vi.fn(),
  listRoutines: vi.fn(),
  listRoutineRuns: vi.fn(),
  listChats: vi.fn(),
  createChat: vi.fn(),
  sendChatMessage: vi.fn(),
  markNotificationsRead: vi.fn(),
  searchMembers: vi.fn(),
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

const soon = (ms: number) => timestampFromDate(new Date(Date.now() + ms));

function reminder(over: MessageInitShape<typeof ReminderSchema> = {}) {
  return create(ReminderSchema, {
    id: "rmd_1",
    note: "Check that the tax fix reached production",
    mode: "followup",
    dueAt: soon(30 * 60_000),
    timezone: "UTC",
    chatId: "chat_1",
    chatTitle: "Checkout tests failing on dev",
    sourceKind: "chat",
    status: "pending",
    ...over,
  });
}

function routine(over: MessageInitShape<typeof RoutineSchema> = {}) {
  return create(RoutineSchema, {
    id: "rtn_1",
    name: "Morning order digest",
    scheduleText: "every day at 08:00",
    trigger: "schedule",
    enabled: true,
    chatId: "chat_rtn_1",
    ...over,
  });
}

function need(over: Partial<AppNotification> = {}): AppNotification {
  return {
    id: "n1",
    key: "inbox:1",
    level: "alert",
    kind: "reminder",
    title: "Reminder · “Supplier price list import”",
    body: "Check the new price list imported cleanly",
    href: "/agent/chat/chat_9",
    action: "Open conversation",
    createdAt: Date.now() - 60_000,
    dismissId: "41",
    ...over,
  };
}

const owner: Viewer = {
  login: "sam@fernhill.invalid",
  displayName: "Sam Rivera",
  kind: IdentityKind.USER,
  agentEnabled: true,
  serverVersion: "dev",
  roles: ["owner"],
  claimed: true,
  hostedDomain: "fernhill.invalid",
  canClaim: false,
  googleAuthEnabled: true,
  claimDomain: "fernhill.invalid",
  pictureUrl: "",
};

function Where() {
  const loc = useLocation();
  const state = loc.state as { pendingText?: string; unsentText?: string } | null;
  return (
    <p data-testid="where">
      {loc.pathname}
      {loc.search} {state?.pendingText ?? ""}
      {state?.unsentText ? `unsent: ${state.unsentText}` : ""}
    </p>
  );
}

function mount(viewer: Viewer = owner, at = "/") {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <ViewerContext.Provider value={viewer}>
      <QueryClientProvider client={qc}>
        <TooltipProvider>
          <ToastHost>
            <MemoryRouter initialEntries={[at]}>
              <Routes>
                <Route path="/" element={<HomePage />} />
                <Route path="*" element={<Where />} />
              </Routes>
            </MemoryRouter>
          </ToastHost>
        </TooltipProvider>
      </QueryClientProvider>
    </ViewerContext.Provider>,
  );
}

describe("HomePage", () => {
  beforeEach(() => {
    for (const fn of Object.values(api)) fn.mockReset();
    resetNotificationsForTests();
    api.listPersonalities.mockResolvedValue({ personalities: [] });
    api.listPlaybooks.mockResolvedValue({ assistant: create(AssistantSchema, { displayName: "Podium", agent: "claude", model: "claude-opus-5" }), playbooks: [] });
    api.listAgents.mockResolvedValue({ agents: catalogue(), defaultAgent: "claude" });
    api.listReminders.mockResolvedValue({ reminders: [] });
    api.listRoutines.mockResolvedValue({ routines: [] });
    api.listRoutineRuns.mockResolvedValue({ runs: [] });
    api.listChats.mockResolvedValue({ chats: [] });
    api.searchMembers.mockResolvedValue({ members: [] });
  });

  it("opens on one box, asks what to work on, and greets a person by name", async () => {
    mount();
    expect(screen.getByRole("heading", { level: 2, name: "Needs you" })).toBeInTheDocument();
    expect(screen.getByText(/^Good (morning|afternoon|evening), Sam · /)).toBeInTheDocument();
    expect(screen.getByText(/What should/)).toHaveTextContent("What should Podium work on?");
    expect(screen.getByTestId("chat-composer")).toHaveFocus();
    expect(screen.getByTestId("chat-composer")).toHaveAttribute("placeholder", "Message Podium");
    // Nothing yet: each panel says so in a line.
    expect(screen.getByText("Nothing is waiting on you.")).toBeInTheDocument();
    expect(await screen.findByText(/Nothing is scheduled/)).toBeInTheDocument();
    expect(await screen.findByText(/No routines yet/)).toBeInTheDocument();
  });

  it("names the deployment, not Podium, where it has a name of its own", async () => {
    api.listPlaybooks.mockResolvedValue({ assistant: create(AssistantSchema, { displayName: "" }), playbooks: [] });
    mount({ ...owner, deploymentName: "Fernhill AI" });
    await waitFor(() => expect(screen.getByText(/What should/)).toHaveTextContent("What should Fernhill AI work on?"));
    expect(screen.getByTestId("chat-composer")).toHaveAttribute("placeholder", "Message Fernhill AI");
  });

  it("writes a starter into the box and sends nothing", async () => {
    mount();
    await userEvent.click(screen.getByRole("button", { name: "Remind me" }));
    await waitFor(() => expect(screen.getByTestId("chat-composer")).toHaveValue("Remind me tomorrow at 9 to "));
    expect(screen.getByTestId("chat-composer")).toHaveFocus();
    expect(api.createChat).not.toHaveBeenCalled();
    // Coming up's own button starts the same sentence, without a time.
    await userEvent.click(await screen.findByRole("button", { name: "New reminder" }));
    await waitFor(() => expect(screen.getByTestId("chat-composer")).toHaveValue("Remind me "));
  });

  it("opens a chat with the first message and goes to it", async () => {
    api.createChat.mockResolvedValue({ chat: { id: "chat_new" } });
    api.sendChatMessage.mockResolvedValue({});
    mount();
    await userEvent.type(screen.getByTestId("chat-composer"), "Why is checkout failing?{Enter}");
    expect(await screen.findByTestId("where")).toHaveTextContent("/agent/chat/chat_new Why is checkout failing?");
    expect(api.createChat).toHaveBeenCalledWith({ title: "" });
    expect(api.sendChatMessage).toHaveBeenCalledWith(
      expect.objectContaining({ chatId: "chat_new", text: "Why is checkout failing?" }),
    );
    // The conversation's list is read on the way, so the chat opens knowing who may write.
    expect(api.listChats).toHaveBeenCalledWith({ page: { limit: 200, cursor: "" } });
  });

  it("leaves before it goes: everything but the box is on its way out while the chat opens", async () => {
    let opened: (v: unknown) => void = () => {};
    api.createChat.mockReturnValue(new Promise((resolve) => (opened = resolve)));
    api.sendChatMessage.mockResolvedValue({});
    const { container } = mount();
    await userEvent.type(screen.getByTestId("chat-composer"), "hello{Enter}");
    expect(container.querySelector("[data-home]")).toHaveClass("home-leaving");
    expect(screen.getByTestId("chat-composer")).toBeDisabled();
    expect(screen.getByRole("button", { name: "Fix a bug" })).toBeDisabled();
    opened({ chat: { id: "chat_new" } });
    expect(await screen.findByTestId("where")).toHaveTextContent("/agent/chat/chat_new");
  });

  it("comes back when the chat could not be opened", async () => {
    api.createChat.mockRejectedValue(new Error("the conductor is restarting"));
    const { container } = mount();
    await userEvent.type(screen.getByTestId("chat-composer"), "hello{Enter}");
    expect(await screen.findByText(/the conductor is restarting/)).toBeInTheDocument();
    await waitFor(() => expect(container.querySelector("[data-home]")).not.toHaveClass("home-leaving"));
    expect(screen.getByTestId("chat-composer")).toBeEnabled();
    // With what was typed, or a hiccup costs somebody their message.
    expect(screen.getByTestId("chat-composer")).toHaveValue("hello");
  });

  it("does not pull back somebody who left while the chat was being opened", async () => {
    let opened: (v: unknown) => void = () => {};
    api.createChat.mockReturnValue(new Promise((resolve) => (opened = resolve)));
    api.sendChatMessage.mockResolvedValue({});
    mount({ ...owner, roles: ["member"], permissions: { chat: "edit" } });
    await userEvent.type(screen.getByTestId("chat-composer"), "hello{Enter}");
    await userEvent.click(screen.getByRole("link", { name: "See what each role allows" }));
    expect(screen.getByTestId("where")).toHaveTextContent("/org/settings/roles");
    opened({ chat: { id: "chat_new" } });
    await waitFor(() => expect(api.sendChatMessage).toHaveBeenCalled());
    await new Promise((resolve) => setTimeout(resolve, 400));
    expect(screen.getByTestId("where")).toHaveTextContent("/org/settings/roles");
  });

  it("waits for the list of assistants before it asks the one in the address", async () => {
    let listed: (v: unknown) => void = () => {};
    api.listPersonalities.mockReturnValue(new Promise((resolve) => (listed = resolve)));
    api.createChat.mockResolvedValue({ chat: { id: "chat_s" } });
    api.sendChatMessage.mockResolvedValue({});
    mount(owner, "/?assistant=p_scout");
    await userEvent.type(screen.getByTestId("chat-composer"), "hi{Enter}");
    expect(api.createChat).not.toHaveBeenCalled();
    listed({ personalities: [create(PersonalitySchema, { id: "p_scout", name: "scout", displayName: "Scout" })] });
    expect(await screen.findByTestId("where")).toHaveTextContent("/agent/chat/a/p_scout/chat_s");
    expect(api.createChat).toHaveBeenCalledWith({ title: "", personalityId: "p_scout" });
  });

  it("says a list could not be loaded instead of that it is empty", async () => {
    api.listReminders.mockRejectedValue(new Error("unavailable"));
    api.listRoutines.mockRejectedValue(new Error("unavailable"));
    mount();
    expect(await screen.findByText("Your reminders and routines could not be loaded.")).toBeInTheDocument();
    expect(screen.getByText("Your routines could not be loaded.")).toBeInTheDocument();
    expect(screen.queryByText(/Nothing is scheduled/)).toBeNull();
    expect(screen.queryByText(/No routines yet/)).toBeNull();
  });

  it("still opens the chat when its first message was refused, and does not pretend it was sent", async () => {
    api.createChat.mockResolvedValue({ chat: { id: "chat_new" } });
    api.sendChatMessage.mockRejectedValue(new Error("no model credential"));
    mount();
    await userEvent.type(screen.getByTestId("chat-composer"), "hello{Enter}");
    const where = await screen.findByTestId("where");
    expect(where).toHaveTextContent("/agent/chat/chat_new");
    // The chat gives it back to the box it opens with.
    expect(where).toHaveTextContent("unsent: hello");
    expect(screen.getByText(/no model credential/)).toBeInTheDocument();
  });

  it("lets the sentence choose who answers when there are personal assistants", async () => {
    api.listPersonalities.mockResolvedValue({
      personalities: [create(PersonalitySchema, { id: "p_scout", name: "scout", displayName: "Scout" })],
    });
    api.createChat.mockResolvedValue({ chat: { id: "chat_s" } });
    api.sendChatMessage.mockResolvedValue({});
    mount();
    await userEvent.click(await screen.findByRole("button", { name: /Assistant: Podium/ }));
    await userEvent.click(await screen.findByRole("menuitem", { name: "Scout" }));
    expect(screen.getByRole("button", { name: /Assistant: Scout/ })).toBeInTheDocument();
    expect(screen.getByTestId("chat-composer")).toHaveAttribute("placeholder", "Message Scout");
    await userEvent.type(screen.getByTestId("chat-composer"), "hi{Enter}");
    expect(await screen.findByTestId("where")).toHaveTextContent("/agent/chat/a/p_scout/chat_s");
    expect(api.createChat).toHaveBeenCalledWith({ title: "", personalityId: "p_scout" });
  });

  it("takes the assistant from the address, and the house assistant when that one is gone", async () => {
    api.listPersonalities.mockResolvedValue({
      personalities: [create(PersonalitySchema, { id: "p_scout", name: "scout", displayName: "Scout" })],
    });
    mount(owner, "/?assistant=p_scout");
    expect(await screen.findByRole("button", { name: /Assistant: Scout/ })).toBeInTheDocument();
  });

  it("lists what needs the viewer as rows that open, and closes a reminder from here", async () => {
    writeNotifications([
      // The question is older by a stated margin: two need()s built in the same tick tie on
      // createdAt, and one built a millisecond later sorts first, so the order is set, not hoped for.
      need(),
      need({ id: "n2", key: "inbox:2", kind: "question", title: "Podium asks you about ENG-212", body: "Round each line item?", href: "/agent/chat/chat_q", createdAt: Date.now() - 120_000, dismissId: undefined }),
      need({ id: "n3", key: "chat-reply:c:1", level: "standard", kind: "reply", title: "New in “a chat”", dismissId: undefined }),
    ]);
    api.markNotificationsRead.mockResolvedValue({});
    mount();
    const card = screen.getByRole("region", { name: "Needs you" });
    const rows = within(within(card).getByTestId("home-needs")).getAllByRole("link");
    expect(rows).toHaveLength(2);
    expect(rows[0]).toHaveAttribute("href", "/agent/chat/chat_9");
    expect(rows[0]).toHaveTextContent("Check the new price list imported cleanly");
    expect(rows[1]).toHaveAttribute("href", "/agent/chat/chat_q");
    expect(within(card).getByText("2")).toBeInTheDocument();
    await userEvent.click(
      within(card).getByRole("button", { name: "Dismiss the reminder: Check the new price list imported cleanly" }),
    );
    expect(api.markNotificationsRead).toHaveBeenCalledWith({ ids: [41n] });
  });

  it("opens a review asked of the viewer on GitHub, in a new tab", async () => {
    writeNotifications([
      need({
        id: "n4", key: "inbox:44", kind: "review", title: "Review requested: Fix tax rounding",
        body: "dana asked for your review of acme/shop#12.", href: "https://github.com/acme/shop/pull/12", dismissId: "44",
      }),
    ]);
    api.markNotificationsRead.mockResolvedValue({});
    mount();
    const card = screen.getByRole("region", { name: "Needs you" });
    const row = within(within(card).getByTestId("home-needs")).getByRole("link");
    expect(row).toHaveAttribute("href", "https://github.com/acme/shop/pull/12");
    expect(row).toHaveAttribute("target", "_blank");
    expect(row).toHaveTextContent("dana asked for your review of acme/shop#12 · ");
    await userEvent.click(within(card).getByRole("button", { name: "Dismiss the review request: Review requested: Fix tax rounding" }));
    expect(api.markNotificationsRead).toHaveBeenCalledWith({ ids: [44n] });
  });

  it("shows what is coming, led by the time, and what routines last did", async () => {
    api.listReminders.mockResolvedValue({ reminders: [reminder()] });
    api.listRoutines.mockResolvedValue({
      routines: [
        routine({ lastRunStatus: "done", lastRunAt: timestampFromDate(new Date(Date.now() - 3_600_000)), nextRunAt: soon(5 * 3_600_000) }),
        routine({ id: "rtn_2", name: "Fix failing CI", trigger: "github", running: true, chatId: "chat_rtn_2" }),
        routine({ id: "rtn_3", name: "Low-stock sweep", lastRunStatus: "idle" }),
        routine({ id: "rtn_4", name: "Fix merge conflicts", trigger: "github", pendingEvents: 2 }),
      ],
    });
    api.listRoutineRuns.mockImplementation(({ id }: { id: string }) =>
      Promise.resolve({ runs: id === "rtn_1" ? [{ id: "run_1", status: "done", chatId: "", chatTitle: "", summary: "42 orders, 3 flagged for review." }] : [] }),
    );
    mount();
    const coming = within(await screen.findByTestId("home-coming-up"));
    const first = coming.getAllByRole("link")[0]!;
    expect(first).toHaveAttribute("href", "/agent/chat/chat_1");
    expect(first).toHaveTextContent("Check that the tax fix reached production");
    expect(first).toHaveTextContent("Reminder · In “Checkout tests failing on dev”");
    expect(first).toHaveTextContent("follow-up");
    expect(first).toHaveTextContent("in 30 minutes");
    expect(coming.getByText("Morning order digest")).toBeInTheDocument();

    const outcomes = within(await screen.findByTestId("home-outcomes"));
    const rows = outcomes.getAllByRole("link");
    expect(rows.map((r) => r.getAttribute("href"))).toEqual(["/agent/chat/chat_rtn_2", "/agent/chat/chat_rtn_1"]);
    expect(rows[0]).toHaveTextContent("Running");
    expect(rows[1]).toHaveTextContent("Done");
    expect(await outcomes.findByText("42 orders, 3 flagged for review.")).toBeInTheDocument();
    const card = screen.getByRole("region", { name: "Routine outcomes" });
    expect(card).toHaveTextContent("1 routine found nothing to do on its last run.");
    expect(card).toHaveTextContent("2 events are waiting for Fix merge conflicts.");
  });

  it("shows somebody whose roles stop at chat only what those roles reach, and says so", async () => {
    mount({ ...owner, roles: ["member"], permissions: { chat: "edit", tasks: "view" } });
    expect(screen.getByRole("region", { name: "Needs you" })).toBeInTheDocument();
    expect(screen.queryByRole("region", { name: "Coming up" })).toBeNull();
    expect(screen.queryByRole("region", { name: "Routine outcomes" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Remind me" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Set up a routine" })).toBeNull();
    expect(screen.getByText(/Your roles cover chat and tasks/)).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "See what each role allows" })).toHaveAttribute("href", "/org/settings/roles");
    // Nothing is asked of the server for panels that are not there.
    await waitFor(() => expect(api.listPersonalities).toHaveBeenCalled());
    expect(api.listReminders).not.toHaveBeenCalled();
    expect(api.listRoutines).not.toHaveBeenCalled();
  });
});
