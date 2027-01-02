import { beforeEach, describe, expect, it } from "vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { NotificationBell } from "./NotificationBell";
import { ToastHost } from "./Toast";
import { resetNotificationsForTests, writeNotifications, type AppNotification } from "../lib/notifications";

const row = (n: number): AppNotification => ({
  id: `n${n}`, key: `inbox:${n}`, level: "alert", title: `Row ${n}`, body: "", href: "/", action: "Open", createdAt: n,
});

function mount() {
  render(
    <QueryClientProvider client={new QueryClient()}>
      <ToastHost>
        <MemoryRouter>
          <NotificationBell />
        </MemoryRouter>
      </ToastHost>
    </QueryClientProvider>,
  );
}

describe("NotificationBell", () => {
  beforeEach(() => resetNotificationsForTests());

  it("is a bell alone with nothing unread", () => {
    mount();
    expect(screen.getByRole("button", { name: "Notifications" })).toHaveTextContent("");
  });

  it("counts what is unread beside the bell, until it is opened", async () => {
    writeNotifications([row(1), row(2), { ...row(3), readAt: 5 }]);
    mount();
    const bell = screen.getByRole("button", { name: "Notifications, 2 unread" });
    expect(bell).toHaveTextContent("2");
    await userEvent.click(bell);
    expect(screen.queryByTestId("bell-count")).not.toBeInTheDocument();
  });

  it("stops counting at 99", () => {
    writeNotifications(Array.from({ length: 120 }, (_, i) => row(i + 1)));
    mount();
    expect(screen.getByTestId("bell-count")).toHaveTextContent("99+");
  });
});
