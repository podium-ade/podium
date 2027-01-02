-- Reminders (0061): something a person asked to be told once, at one moment.

-- name: CreateReminder :one
insert into reminders (id, owner_login, note, mode, due_at, timezone, chat_id, source_kind, ref, slack_dm, schedule)
values (@id, @owner_login, @note, @mode, @due_at, @timezone, sqlc.narg(chat_id), @source_kind, @ref, @slack_dm, @schedule)
returning *;

-- name: GetReminder :one
select * from reminders where id = @id;

-- ListReminders is a person's reminders: those still to come, soonest first, then those that
-- fired, failed or were cancelled, the most recently settled first: what just fired comes before
-- a reminder for next week that was cancelled yesterday.
-- name: ListReminders :many
select * from reminders
 where owner_login = @owner_login
   and (@include_done::bool or status = 'pending')
   and (@chat_id::text = '' or chat_id = @chat_id::text)
 order by (status = 'pending') desc,
          case when status = 'pending' then due_at end asc,
          updated_at desc,
          due_at desc
 limit @page_limit::int;

-- CountPendingReminders is how many of a person's reminders have yet to fire.
-- name: CountPendingReminders :one
select count(*)::int from reminders where owner_login = @owner_login and status = 'pending';

-- CancelReminder cancels one of a person's reminders that has yet to fire. No row back means
-- it is not theirs, or it already fired, failed or was cancelled.
-- name: CancelReminder :one
update reminders set status = 'cancelled', claimed_until = null, updated_at = now()
 where id = @id and owner_login = @owner_login and status = 'pending'
returning *;

-- RescheduleReminder moves one of a person's reminders to a new time: one still to come, or one
-- that already fired (a snooze), which is armed again. No row back means it is not theirs, or
-- it was cancelled or given up on. With no schedule given, one that repeats goes on repeating as
-- it did, in its own timezone, after the time it is moved to; with one, it repeats on that, and
-- an empty one makes it fire once.
-- name: RescheduleReminder :one
update reminders
   set due_at = @due_at,
       timezone = case when sqlc.narg(schedule)::text is null and schedule <> '' then timezone else @timezone end,
       schedule = coalesce(sqlc.narg(schedule)::text, schedule),
       status = 'pending', failure = '', claimed_until = null, updated_at = now(),
       fired_at = case when coalesce(sqlc.narg(schedule)::text, schedule) <> '' then fired_at end
 where id = @id and owner_login = @owner_login and status in ('pending', 'fired')
returning *;

-- ForgetReminderNotice takes a reminder's last firing out of its owner's inbox, when it is armed
-- again: its next firing is a new item, not the old one read.
-- name: ForgetReminderNotice :exec
delete from notifications where reminder_id = @reminder_id::text and kind = 'reminder';

-- ClaimDueReminders takes the reminders whose time has come for one delivery each: none
-- another conductor is delivering, unless that delivery's claim ran out. The claim is the
-- only thing written; FinishReminder or ReleaseReminder settles it.
-- name: ClaimDueReminders :many
update reminders set claimed_until = @claimed_until::timestamptz
 where id in (
   select r.id from reminders r
    where r.status = 'pending' and r.due_at <= @now
      and (r.claimed_until is null or r.claimed_until < @now)
    order by r.due_at
    limit @page_limit::int
    for update skip locked)
returning *;

-- FinishReminder settles a claimed reminder: fired, or failed and why.
-- name: FinishReminder :exec
update reminders
   set status = @status, failure = @failure, claimed_until = null, updated_at = now(),
       fired_at = case when @status::text = 'fired' then now() else fired_at end
 where id = @id and status = 'pending';

-- RepeatReminder moves a repeating reminder on to its next time once this one is dealt with: said,
-- or passed over and why. One its owner moved while it was being delivered is left as they set it.
-- name: RepeatReminder :exec
update reminders
   set due_at = @next_due, failure = @failure, claimed_until = null, updated_at = now(),
       fired_at = case when @said::bool then now() else fired_at end
 where id = @id and status = 'pending' and schedule <> '' and due_at = @was_due;

-- ReleaseReminder gives a claimed reminder back, to be delivered on a later tick.
-- name: ReleaseReminder :exec
update reminders set claimed_until = null where id = @id and status = 'pending';

-- LinkReminderTurn records the turn a follow-up started.
-- name: LinkReminderTurn :exec
update reminders set turn_id = @turn_id::text where id = @id;

-- CountFollowUpsSince is how many of a person's follow-ups fired since a moment.
-- name: CountFollowUpsSince :one
select count(*)::int from reminders
 where owner_login = @owner_login and mode = 'followup' and status = 'fired' and fired_at >= @since::timestamptz;

-- GetReminderPrefs is how a person wants to be told of their reminders (0062). No row is the
-- default.
-- name: GetReminderPrefs :one
select * from reminder_prefs where login = @login;

-- SetReminderPrefs records how a person wants to be told of their reminders.
-- name: SetReminderPrefs :one
insert into reminder_prefs (login, slack_dm, updated_at)
values (@login, @slack_dm, now())
on conflict (login) do update set slack_dm = excluded.slack_dm, updated_at = excluded.updated_at
returning *;
