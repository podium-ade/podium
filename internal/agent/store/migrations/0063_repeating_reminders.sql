-- A reminder may repeat (docs/agent.md, "Repeating"): schedule is a five-field cron expression
-- read in the reminder's timezone, and empty is a reminder that fires once. A repeating one is
-- one row for the whole series: when it fires, due_at moves to its next time and it stays
-- pending, so cancelling the row ends the series. fired_at is when it was last said.
alter table reminders add column if not exists schedule text not null default '';
-- It is only ever said. Work that recurs is a routine, with a history and a spend cap.
alter table reminders drop constraint if exists reminders_repeat_check;
alter table reminders add constraint reminders_repeat_check check (schedule = '' or mode = 'nudge');

-- The inbox has a reminder once for each time it came due, where it had it once.
alter table notifications add column if not exists reminder_due_at timestamptz;
update notifications n set reminder_due_at = r.due_at
  from reminders r where r.id = n.reminder_id and n.reminder_due_at is null;
drop index if exists notifications_reminder_once_idx;
create unique index if not exists notifications_reminder_due_idx
  on notifications (reminder_id, reminder_due_at) where kind = 'reminder';
