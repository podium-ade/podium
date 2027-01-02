import { beforeEach, describe, expect, it, vi } from "vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter, Route, Routes } from "react-router";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { create, type MessageInitShape } from "@bufbuild/protobuf";
import { timestampDate, timestampFromDate } from "@bufbuild/protobuf/wkt";
import { ReminderSchema } from "../../gen/podium/agent/v1/agent_pb";
import { ToastHost } from "../Toast";
import { RemindersPanel } from "./RemindersPanel";

const listReminders = vi.fn();
const createReminder = vi.fn();
const cancelReminder = vi.fn();
const rescheduleReminder = vi.fn();
const setReminderPrefs = vi.fn();

vi.mock("../../lib/client", async () => {
  const actual = await vi.importActual<typeof import("../../lib/client")>("../../lib/client");
  return {
    ...actual,
    agent: {
      listReminders: (...a: unknown[]) => listReminders(...a),
      createReminder: (...a: unknown[]) => createReminder(...a),
      cancelReminder: (...a: unknown[]) => cancelReminder(...a),
      rescheduleReminder: (...a: unknown[]) => rescheduleReminder(...a),
      setReminderPrefs: (...a: unknown[]) => setReminderPrefs(...a),
    },
  };
});

function reminder(over: MessageInitShape<typeof ReminderSchema> = {}) {
  return create(ReminderSchema, {
    id: "rmd_1",
    note: "Check that #42's CI went green",
    mode: "nudge",
    dueAt: timestampFromDate(new Date(Date.now() + 2 * 3_600_000)),
    timezone: "UTC",
    chatId: "chat_r",
    chatTitle: "Release",
    sourceKind: "chat",
    status: "pending",
    ...over,
  });
}

function mount() {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>
      <ToastHost>
        <MemoryRouter initialEntries={["/agent/reminders"]}>
          <Routes>
            <Route path="/agent/reminders" element={<RemindersPanel />} />
            <Route path="/agent/chat/*" element={<p>chat open</p>} />
          </Routes>
        </MemoryRouter>
      </ToastHost>
    </QueryClientProvider>,
  );
}

describe("RemindersPanel", () => {
  beforeEach(() => {
    for (const fn of [listReminders, createReminder, cancelReminder, rescheduleReminder, setReminderPrefs]) fn.mockReset();
  });

  it("lists what is coming up, where each is said, and what became of the earlier ones", async () => {
    listReminders.mockResolvedValue({
      reminders: [
        reminder(),
        reminder({ id: "rmd_2", note: "Renew the domain", chatId: "", chatTitle: "", sourceKind: "", slackDm: true, mode: "nudge" }),
        reminder({ id: "rmd_3", note: "Look at the canary", mode: "followup", status: "fired" }),
        reminder({ id: "rmd_4", note: "Standup notes", status: "failed", failure: "its conversation was busy for a day" }),
      ],
      slackDmAvailable: true,
    });
    mount();
    const coming = await screen.findByRole("region", { name: "Coming up" });
    const rows = within(coming).getAllByTestId("reminder-row");
    expect(rows).toHaveLength(2);
    expect(within(rows[0]!).getByRole("link", { name: "In “Release”" })).toHaveAttribute("href", "/agent/chat/chat_r");
    expect(rows[0]).toHaveTextContent("in 2 hours");
    expect(rows[1]).toHaveTextContent("Inbox and Slack");
    const earlier = screen.getByRole("region", { name: "Earlier" });
    expect(within(earlier).getByText("follow-up")).toBeInTheDocument();
    expect(within(earlier).getByText("its conversation was busy for a day")).toBeInTheDocument();
    expect(within(earlier).getByText("not said")).toBeInTheDocument();
    expect(within(earlier).getByText("said")).toBeInTheDocument();
    expect(listReminders).toHaveBeenCalledWith({ includeDone: true, limit: 200 });
  });

  it("puts what is coming up under its day, and marks the next one", async () => {
    const day = 86_400_000;
    listReminders.mockResolvedValue({
      reminders: [
        reminder({ id: "rmd_far", note: "Far off", dueAt: timestampFromDate(new Date(Date.now() + 9 * day)) }),
        reminder({ id: "rmd_near", note: "Soon", dueAt: timestampFromDate(new Date(Date.now() + 20 * 60_000)) }),
      ],
      slackDmAvailable: false,
    });
    mount();
    const days = await screen.findAllByTestId("reminder-day");
    expect(days).toHaveLength(2);
    const rows = screen.getAllByTestId("reminder-row");
    expect(rows[0]).toHaveTextContent("Soon");
    expect(rows[0]).toHaveAttribute("data-next", "true");
    expect(rows[1]).not.toHaveAttribute("data-next");
  });

  it("asks the browser for desktop notifications from its switch", async () => {
    const requestPermission = vi.fn(async () => {
      Fake.permission = "granted";
      return "granted";
    });
    const Fake = { permission: "default" as NotificationPermission, requestPermission };
    vi.stubGlobal("Notification", Fake);
    try {
      listReminders.mockResolvedValue({ reminders: [], slackDmAvailable: false });
      mount();
      const toggle = await screen.findByRole("switch", { name: "Desktop notifications" });
      expect(toggle).not.toBeChecked();
      await userEvent.click(toggle);
      await waitFor(() => expect(toggle).toBeChecked());
      expect(requestPermission).toHaveBeenCalledTimes(1);
      expect(screen.getByRole("button", { name: "Send a test" })).toBeInTheDocument();
      await userEvent.click(toggle);
      await waitFor(() => expect(toggle).not.toBeChecked());
      expect(requestPermission).toHaveBeenCalledTimes(1);
    } finally {
      vi.unstubAllGlobals();
      window.localStorage.clear();
    }
  });

  it("says where to allow desktop notifications the browser blocks", async () => {
    vi.stubGlobal("Notification", { permission: "denied", requestPermission: vi.fn() });
    try {
      listReminders.mockResolvedValue({ reminders: [], slackDmAvailable: false });
      mount();
      expect(await screen.findByRole("switch", { name: "Desktop notifications" })).toBeDisabled();
      expect(screen.getByText(/blocks notifications from Podium/)).toBeInTheDocument();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("sends every reminder on Slack once the person turns it on", async () => {
    listReminders.mockResolvedValue({ reminders: [], slackDmAvailable: true, prefs: { slackDm: false } });
    setReminderPrefs.mockResolvedValue({ prefs: { slackDm: true } });
    mount();
    const toggle = await screen.findByRole("switch", { name: "Slack direct messages" });
    expect(toggle).not.toBeChecked();
    listReminders.mockResolvedValue({ reminders: [], slackDmAvailable: true, prefs: { slackDm: true } });
    await userEvent.click(toggle);
    await waitFor(() => expect(setReminderPrefs).toHaveBeenCalledWith({ prefs: { slackDm: true } }));
    await waitFor(() => expect(toggle).toBeChecked());

    // Then a reminder set here goes to Slack whatever its own switch says.
    await userEvent.click(screen.getByTestId("reminders-new-empty"));
    const own = screen.getByRole("switch", { name: "Also send it to me on Slack" });
    expect(own).toBeChecked();
    expect(own).toBeDisabled();
    expect(screen.getByText(/Every reminder of yours goes to you on Slack/)).toBeInTheDocument();
  });

  it("cannot send every reminder on Slack while Slack is not connected, but can stop", async () => {
    listReminders.mockResolvedValue({ reminders: [], slackDmAvailable: false, prefs: { slackDm: false } });
    const first = mount();
    expect(await screen.findByRole("switch", { name: "Slack direct messages" })).toBeDisabled();
    first.unmount();

    listReminders.mockResolvedValue({ reminders: [], slackDmAvailable: false, prefs: { slackDm: true } });
    mount();
    const toggle = await screen.findByRole("switch", { name: "Slack direct messages" });
    expect(toggle).toBeEnabled();
    expect(screen.getByText(/Turn this off, or connect Slack again/)).toBeInTheDocument();
  });

  it("says so, and shows the list as it is, when a reminder was cancelled elsewhere", async () => {
    const { ConnectError, Code } = await import("@connectrpc/connect");
    listReminders.mockResolvedValueOnce({ reminders: [reminder()], slackDmAvailable: false });
    listReminders.mockResolvedValue({ reminders: [], slackDmAvailable: false });
    cancelReminder.mockRejectedValue(
      new ConnectError("that reminder is not waiting any more: it fired or was cancelled, maybe in another tab", Code.NotFound),
    );
    mount();
    await userEvent.click(await screen.findByRole("button", { name: /Actions for the reminder/ }));
    await userEvent.click(await screen.findByRole("menuitem", { name: "Cancel reminder" }));
    expect(
      await screen.findByText("That reminder is not waiting any more: it fired or was cancelled, maybe in another tab."),
    ).toBeInTheDocument();
    await waitFor(() => expect(screen.queryByTestId("reminder-row")).not.toBeInTheDocument());
  });

  it("gives focus back to what opened the dialog when it closes", async () => {
    listReminders.mockResolvedValue({ reminders: [reminder()], slackDmAvailable: false });
    mount();
    const move = await screen.findByRole("button", { name: "Move" });
    move.focus();
    await userEvent.keyboard("{Enter}");
    expect(await screen.findByRole("dialog")).toBeInTheDocument();
    await userEvent.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    await waitFor(() => expect(move).toHaveFocus());
  });

  it("shows the start of a long note, and all of it when asked", async () => {
    const long = "Check the drivetrain stock levels across every warehouse. ".repeat(10);
    listReminders.mockResolvedValue({ reminders: [reminder({ note: long })], slackDmAvailable: false });
    mount();
    const more = await screen.findByRole("button", { name: "Show all of it" });
    expect(more).toHaveAttribute("aria-expanded", "false");
    await userEvent.click(more);
    expect(screen.getByRole("button", { name: "Show less" })).toHaveAttribute("aria-expanded", "true");
  });

  it("names the deployment by its own name, not Podium's, in how you are told", async () => {
    const meta = document.createElement("meta");
    meta.name = "podium-deployment-name";
    meta.content = "Acme AI";
    document.head.append(meta);
    vi.stubGlobal("Notification", { permission: "denied", requestPermission: vi.fn() });
    try {
      listReminders.mockResolvedValue({ reminders: [], slackDmAvailable: true, prefs: { slackDm: false } });
      mount();
      expect(await screen.findByText(/This browser blocks notifications from Acme AI\./)).toBeInTheDocument();
      expect(screen.getByText(/so it reaches you with Acme AI closed/)).toBeInTheDocument();
      expect(screen.getByRole("region", { name: "How you are told" })).not.toHaveTextContent("Podium");
    } finally {
      meta.remove();
      vi.unstubAllGlobals();
    }
  });

  it("sets one that repeats, with the schedule a routine is given", async () => {
    listReminders.mockResolvedValue({ reminders: [], slackDmAvailable: false });
    createReminder.mockResolvedValue({ reminder: reminder({ schedule: "0 9 * * *" }) });
    mount();
    await userEvent.click(await screen.findByTestId("reminders-new-empty"));
    await userEvent.type(screen.getByLabelText("Remind me to"), "check PRs");
    await userEvent.click(screen.getByRole("radio", { name: "Repeats" }));
    expect(screen.queryByTestId("reminder-when")).not.toBeInTheDocument();
    expect(screen.getByTestId("schedule-summary")).toHaveTextContent("Weekdays at 09:00");
    await userEvent.click(screen.getByRole("button", { name: "Every day" }));
    await userEvent.click(screen.getByTestId("reminder-save"));
    await waitFor(() => expect(createReminder).toHaveBeenCalledTimes(1));
    expect(createReminder.mock.calls[0]![0]).toMatchObject({ note: "check PRs", schedule: "0 9 * * *", dueAt: undefined });
    expect(await screen.findByText(/^Reminder set, first for/)).toBeInTheDocument();
  });

  it("will not save a cron expression that is not one", async () => {
    listReminders.mockResolvedValue({ reminders: [], slackDmAvailable: false });
    mount();
    await userEvent.click(await screen.findByTestId("reminders-new-empty"));
    await userEvent.type(screen.getByLabelText("Remind me to"), "check PRs");
    await userEvent.click(screen.getByRole("radio", { name: "Repeats" }));
    await userEvent.click(screen.getByTestId("schedule-mode-cron"));
    await userEvent.clear(screen.getByLabelText("Cron expression"));
    expect(screen.getByTestId("reminder-save")).toBeDisabled();
  });

  it("says what one repeats on, changes it, and ends it for good", async () => {
    const r = reminder({ schedule: "0 9 * * *", timezone: "America/Toronto", failure: "its conversation was busy for a day" });
    listReminders.mockResolvedValue({ reminders: [r], slackDmAvailable: false });
    rescheduleReminder.mockResolvedValue({ reminder: r });
    cancelReminder.mockResolvedValue({});
    mount();
    expect(await screen.findByTestId("reminder-repeats")).toHaveTextContent("Every day at 09:00");
    expect(screen.getByTestId("reminder-status")).toHaveTextContent("Not said last time: its conversation was busy for a day");
    await userEvent.click(screen.getByRole("button", { name: "Change" }));
    expect(screen.getByRole("radio", { name: "Repeats" })).toBeChecked();
    await userEvent.click(screen.getByRole("button", { name: "Weekdays" }));
    await userEvent.click(screen.getByTestId("reminder-save"));
    await waitFor(() =>
      expect(rescheduleReminder).toHaveBeenCalledWith({
        id: r.id,
        dueAt: undefined,
        schedule: "0 9 * * 1-5",
        timezone: "America/Toronto",
      }),
    );
    await userEvent.click(await screen.findByRole("button", { name: /Actions for the reminder/ }));
    await userEvent.click(await screen.findByRole("menuitem", { name: "Cancel reminder" }));
    expect(await screen.findByText("Reminder cancelled. It will not repeat.")).toBeInTheDocument();
  });

  it("cancels one that is waiting", async () => {
    listReminders.mockResolvedValue({ reminders: [reminder()], slackDmAvailable: false });
    cancelReminder.mockResolvedValue({});
    mount();
    await userEvent.click(await screen.findByRole("button", { name: /Actions for the reminder/ }));
    await userEvent.click(await screen.findByRole("menuitem", { name: "Cancel reminder" }));
    await waitFor(() => expect(cancelReminder).toHaveBeenCalledWith({ id: "rmd_1" }));
    expect(await screen.findByText("Reminder cancelled.")).toBeInTheDocument();
  });

  it("sets one for the inbox at a time in its timezone, and on Slack when asked", async () => {
    listReminders.mockResolvedValue({ reminders: [], slackDmAvailable: true });
    createReminder.mockImplementation(async (req: { dueAt: never; timezone: string }) => ({
      reminder: reminder({ dueAt: req.dueAt, timezone: req.timezone }),
    }));
    mount();
    await userEvent.click(await screen.findByTestId("reminders-new-empty"));
    const save = screen.getByTestId("reminder-save");
    expect(save).toBeDisabled();
    await userEvent.type(screen.getByLabelText("Remind me to"), "Renew the domain");
    const when = screen.getByLabelText("When");
    await userEvent.clear(when);
    await userEvent.type(when, "2099-01-02T09:00");
    await userEvent.click(screen.getByRole("switch", { name: "Also send it to me on Slack" }));
    await userEvent.click(save);
    await waitFor(() => expect(createReminder).toHaveBeenCalledTimes(1));
    const req = createReminder.mock.calls[0]![0] as { note: string; dueAt: never; timezone: string; slackDm: boolean };
    expect(req.note).toBe("Renew the domain");
    expect(req.slackDm).toBe(true);
    const tz = req.timezone;
    const wall = new Intl.DateTimeFormat("en-CA", {
      timeZone: tz,
      hourCycle: "h23",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
    }).format(timestampDate(req.dueAt));
    expect(wall).toBe("2099-01-02, 09:00");
  });

  it("cannot send to Slack when Slack is not connected, and says so", async () => {
    listReminders.mockResolvedValue({ reminders: [], slackDmAvailable: false });
    mount();
    await userEvent.click(await screen.findByTestId("reminders-new-empty"));
    expect(screen.getByRole("switch", { name: "Also send it to me on Slack" })).toBeDisabled();
    expect(screen.getByText("Slack is not connected, so it can only go to your inbox.")).toBeInTheDocument();
  });

  it("moves one to a new time", async () => {
    listReminders.mockResolvedValue({ reminders: [reminder({ timezone: "America/Toronto" })], slackDmAvailable: false });
    rescheduleReminder.mockImplementation(async (req: { dueAt: never }) => ({ reminder: reminder({ dueAt: req.dueAt }) }));
    mount();
    await userEvent.click(await screen.findByRole("button", { name: "Move" }));
    const when = screen.getByLabelText("When");
    await userEvent.clear(when);
    await userEvent.type(when, "2099-01-02T09:00");
    await userEvent.click(screen.getByTestId("reminder-save"));
    await waitFor(() => expect(rescheduleReminder).toHaveBeenCalledTimes(1));
    const req = rescheduleReminder.mock.calls[0]![0] as { id: string; dueAt: never; timezone: string };
    expect(req.id).toBe("rmd_1");
    expect(req.timezone).toBe("America/Toronto");
    expect(timestampDate(req.dueAt).toISOString()).toBe("2099-01-02T14:00:00.000Z");
  });
});
