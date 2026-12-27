import { AlarmClock } from "lucide-react";
import { Link } from "react-router";
import { useQuery } from "@tanstack/react-query";
import { agent } from "../../../lib/client";
import { chatRemindersKey, soon, untilText, whenText } from "../../../lib/reminders";
import { cn } from "../../../lib/utils";
import { Button } from "../../ui/button";
import { Tooltip } from "../../ui/tooltip";

/**
 * ChatReminders is the viewer's reminders waiting in this conversation, as one mark in its
 * header: set by asking the assistant here, said here when they come due. Nobody else's are
 * shown, here or anywhere. It opens the Reminders page, where they are moved or cancelled.
 */
export function ChatReminders({ chatId }: { chatId: string }) {
  const list = useQuery({
    queryKey: chatRemindersKey(chatId),
    queryFn: () => agent.listReminders({ chatId }),
    // The assistant sets one mid-conversation, and one fires on its own.
    refetchInterval: 15_000,
  });
  const waiting = list.data?.reminders ?? [];
  if (waiting.length === 0) return null;
  const next = waiting[0]!;
  const label =
    waiting.length === 1
      ? `A reminder of yours is waiting here: ${whenText(next.dueAt, next.timezone)}`
      : `${waiting.length} reminders of yours are waiting here; the next ${whenText(next.dueAt, next.timezone)}`;
  return (
    <Tooltip label={`${label}. Only you see them.`}>
      <Button
        asChild
        size="xs"
        variant="outline"
        data-testid="chat-reminders"
        className={cn("tabular-nums", soon(next.dueAt) && "border-run/60 text-run")}
      >
        <Link to="/agent/reminders" aria-label={label}>
          <AlarmClock aria-hidden />
          {waiting.length === 1 ? untilText(next.dueAt) : waiting.length}
        </Link>
      </Button>
    </Tooltip>
  );
}
