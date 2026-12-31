import { beforeEach, describe, expect, it, vi } from "vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router";
import { render, screen, waitFor } from "@testing-library/react";
import { create } from "@bufbuild/protobuf";
import { timestampFromDate } from "@bufbuild/protobuf/wkt";
import { ReminderSchema } from "../../../gen/podium/agent/v1/agent_pb";
import { TooltipProvider } from "../../ui/tooltip";
import { ChatReminders } from "./ChatReminders";

const listReminders = vi.fn();

vi.mock("../../../lib/client", async () => {
  const actual = await vi.importActual<typeof import("../../../lib/client")>("../../../lib/client");
  return { ...actual, agent: { listReminders: (...a: unknown[]) => listReminders(...a) } };
});

function mount() {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>
      <TooltipProvider>
        <MemoryRouter>
          <ChatReminders chatId="chat_r" />
        </MemoryRouter>
      </TooltipProvider>
    </QueryClientProvider>,
  );
}

const soon = (h: number) =>
  create(ReminderSchema, {
    id: `rmd_${h}`,
    note: "x",
    timezone: "UTC",
    status: "pending",
    dueAt: timestampFromDate(new Date(Date.now() + h * 3_600_000)),
  });

describe("ChatReminders", () => {
  beforeEach(() => listReminders.mockReset());

  it("shows nothing when the viewer has no reminder waiting here", async () => {
    listReminders.mockResolvedValue({ reminders: [] });
    mount();
    await waitFor(() => expect(listReminders).toHaveBeenCalledWith({ chatId: "chat_r" }));
    expect(screen.queryByTestId("chat-reminders")).toBeNull();
  });

  it("says when the one waiting is, and how many when there are several", async () => {
    listReminders.mockResolvedValue({ reminders: [soon(3)] });
    const view = mount();
    const chip = await screen.findByTestId("chat-reminders");
    expect(chip).toHaveTextContent("in 3 hours");
    expect(chip).toHaveAttribute("href", "/agent/reminders");
    view.unmount();

    listReminders.mockResolvedValue({ reminders: [soon(1), soon(5)] });
    mount();
    const many = await screen.findByTestId("chat-reminders");
    expect(many).toHaveTextContent("2");
    expect(many.getAttribute("aria-label")).toMatch(/^2 reminders of yours are waiting here/);
  });
});
