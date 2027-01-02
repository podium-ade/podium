import { Bell } from "lucide-react";
import { NotificationInbox } from "./NotificationInbox";
import { Button } from "./ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuTrigger } from "./ui/dropdown-menu";
import { useNotificationList } from "../hooks/useNotifications";
import { readNotifications, writeNotifications } from "../lib/notifications";
import { cn } from "../lib/utils";

/** NotificationBell is the inbox. It is the last control on the page toolbar. The count is unread open rows. */
export function NotificationBell() {
  const rows = useNotificationList();
  const unread = rows.filter((row) => row.resolvedAt == null && row.readAt == null).length;

  return (
    <DropdownMenu
      onOpenChange={(open) => {
        if (!open) return;
        const pending = readNotifications().filter((row) => row.resolvedAt == null && row.readAt == null);
        if (pending.length === 0) return;
        const now = Date.now();
        const ids = new Set(pending.map((row) => row.id));
        writeNotifications(
          readNotifications().map((row) => (ids.has(row.id) ? { ...row, readAt: now } : row)),
        );
      }}
    >
      <DropdownMenuTrigger asChild>
        {/* The height of the page's own actions beside it; a phone's is a full touch target. Unread
            is said in the button itself: the bell fills in and the count stands beside it. */}
        <Button
          type="button"
          variant="outline"
          size="icon-sm"
          aria-label={unread > 0 ? `Notifications, ${unread} unread` : "Notifications"}
          className={cn(
            "shrink-0 data-[state=open]:bg-raised max-md:size-11",
            unread > 0 && "w-auto gap-1.5 px-2.5 max-md:w-auto max-md:px-3",
          )}
        >
          <Bell className={unread > 0 ? "fill-current text-run" : undefined} />
          {unread > 0 ? (
            <span data-testid="bell-count" className="text-sm leading-none tabular-nums">
              {unread > 99 ? "99+" : unread}
            </span>
          ) : null}
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-96 p-3">
        <p className="mb-3 text-sm font-medium text-fg">Notifications</p>
        <NotificationInbox rows={rows} />
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
