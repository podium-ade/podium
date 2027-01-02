-- Phase 5 of docs/agent.md: sharing a chat, reading it, and being told.
-- The rules are 0035_chat_sharing.sql's chat_role and chat_visible_to; these are the writes.

-- name: ChatRole :one
select chat_role(c.id, @viewer::text)::text as role from chats c where c.id = @id;

-- ShareChatWith is the owner sharing by name. It overwrites a previous grant's role: sharing
-- again as editor is how a viewer is promoted, and as viewer how an editor is demoted.
-- inserted is true for a first grant, which is what decides whether to notify.
-- name: ShareChatWith :one
insert into chat_access (chat_id, login, role, granted_by, granted_at)
values (@chat_id, @login, @role, @granted_by, @granted_at)
on conflict (chat_id, login) do update
  set role = excluded.role, granted_by = excluded.granted_by, granted_at = excluded.granted_at
returning (xmax = 0)::bool as inserted;

-- JoinChatAccess is opening a chat by link or through members access: the row that keeps it
-- in the opener's lists afterwards. It never overwrites — an explicit share stays what the
-- owner made it — so a link set to viewer cannot demote an editor who opens it.
-- name: JoinChatAccess :execrows
insert into chat_access (chat_id, login, role, granted_by, granted_at)
values (@chat_id, @login, @role, @granted_by, @granted_at)
on conflict (chat_id, login) do nothing;

-- GrantChatEditor makes login an editor of a chat: a new row, or a viewer's raised. An
-- editor's row is left as it is, granted_by included.
-- name: GrantChatEditor :execrows
insert into chat_access (chat_id, login, role, granted_by, granted_at)
values (@chat_id, @login, 'editor', @granted_by, @granted_at)
on conflict (chat_id, login) do update
   set role = 'editor', granted_by = excluded.granted_by, granted_at = excluded.granted_at
 where chat_access.role = 'viewer';

-- name: RevokeChatAccess :execrows
delete from chat_access where chat_id = @chat_id and login = @login;

-- LeaveChat takes somebody out of a chat that is not theirs: their access row and their
-- participant row. Speaking in it again (from any surface) makes them a participant again,
-- which is the same rule that put them there in the first place.
-- name: LeaveChat :one
with a as (
  delete from chat_access ca where ca.chat_id = @chat_id::text and ca.login = @login::text returning 1
), p as (
  delete from chat_participants cp where cp.chat_id = @chat_id::text and cp.login = @login::text returning 1
)
select ((select count(*) from a) + (select count(*) from p))::bigint as removed;

-- ListChatAccess is the share dialog's "people with access": every named grant, with what
-- the person's own accounts say about their name and picture.
-- name: ListChatAccess :many
select a.chat_id, a.login, a.role, a.granted_by, a.granted_at,
  coalesce((select i.display_name from identities i
             where i.login = a.login and i.display_name <> ''
             order by (i.provider = 'web') desc, i.verified_at desc limit 1), '')::text as name,
  coalesce((select i.avatar_url from identities i
             where i.login = a.login and i.avatar_url <> ''
             order by i.verified_at desc limit 1), '')::text as avatar
  from chat_access a
 where a.chat_id = @chat_id
 order by a.granted_at, a.login;

-- name: SetChatGeneralAccess :one
update chats set general_access = @general_access, general_role = @general_role
 where id = @id
returning *;

-- name: SetChatLinkToken :one
update chats set link_token = @link_token where id = @id
returning *;

-- MarkChatRead moves a read mark forward and never back: two tabs reporting out of order
-- leave the furthest one.
-- name: MarkChatRead :exec
insert into chat_reads (chat_id, login, last_read_seq, updated_at)
values (@chat_id, @login, @seq, now())
on conflict (chat_id, login) do update
  set last_read_seq = greatest(chat_reads.last_read_seq, excluded.last_read_seq),
      updated_at = excluded.updated_at;

-- name: NotifyShare :exec
insert into notifications (login, kind, chat_id, actor)
values (@login, 'share', @chat_id::text, @actor)
on conflict (login, chat_id) where kind = 'share' do nothing;

-- NotifyRoutine tells a routine's owner that Podium or an admin paused it, and why.
-- name: NotifyRoutine :exec
insert into notifications (login, kind, chat_id, actor, detail)
values (@login, 'routine', @chat_id::text, @actor, @detail);

-- NotifyQuestion puts a question the assistant asked in a conversation in the
-- inbox of the person it is asked of (0051). While one is open in that conversation for them, a
-- new question replaces its text and seq: one item per person and conversation, never two.
-- name: NotifyQuestion :exec
insert into notifications (login, kind, chat_id, seq, actor, detail)
values (@login, 'question', @chat_id::text, @seq, @actor, @detail)
on conflict (chat_id, login) where kind = 'question' and read_at is null do update
  set detail = excluded.detail, seq = excluded.seq, actor = excluded.actor;

-- NotifyReminder puts a reminder that came due in its owner's inbox, once: a delivery made
-- again after a conductor died is not a second item. One that repeats is a new item each time it
-- comes due, in place of the last: a week away is one reminder to close, not seven. It reports
-- whether it put one there.
-- name: NotifyReminder :one
with put as (
  insert into notifications (login, kind, chat_id, reminder_id, reminder_due_at, detail)
  values (@login, 'reminder', sqlc.narg(chat_id), @reminder_id::text, @due_at::timestamptz, @detail)
  on conflict (reminder_id, reminder_due_at) where kind = 'reminder' do nothing
  returning id
), replaced as (
  delete from notifications n
   where n.reminder_id = @reminder_id::text and n.kind = 'reminder' and exists (select 1 from put)
)
select count(*)::int from put;

-- NotifyReview puts a pull request that asks for a person's review in their inbox (0064). Asked
-- again while it is open, it is the same item with the newest title.
-- name: NotifyReview :exec
insert into notifications (login, kind, pull_repo, pull_number, actor, detail)
values (@login, 'review', @repo::text, @number::int, @actor, @detail)
on conflict (pull_repo, pull_number, login) where kind = 'review' and read_at is null do update
  set detail = excluded.detail,
      actor = case when excluded.actor = '' then notifications.actor else excluded.actor end;

-- NotifyReviewFound is NotifyReview for a request found by asking GitHub, not heard of as it was
-- made. One this person has had an item for before is left alone: they dismissed it.
-- name: NotifyReviewFound :execrows
insert into notifications (login, kind, pull_repo, pull_number, detail)
select @login, 'review', @repo::text, @number::int, @detail
 where not exists (select 1 from notifications
                    where kind = 'review' and login = @login
                      and pull_repo = @repo::text and pull_number = @number::int)
on conflict do nothing;

-- ResolveReviews closes a pull request's open review request: one person's, or everybody's with
-- an empty login.
-- name: ResolveReviews :execrows
update notifications set read_at = now()
 where kind = 'review' and read_at is null
   and pull_repo = @repo::text and pull_number = @number::int
   and (@login::text = '' or login = @login::text);

-- ResolveReviewsExcept closes a person's open review requests in @owner's repositories that are
-- not among @still ("<owner>/<name>#<n>"), the ones GitHub says still wait. One newer than
-- @before is left: GitHub's search lags what the webhook already said.
-- name: ResolveReviewsExcept :execrows
update notifications set read_at = now()
 where kind = 'review' and read_at is null and login = @login and created_at < @before
   and lower(split_part(pull_repo, '/', 1)) = lower(@owner::text)
   and not (pull_repo || '#' || pull_number = any(@still::text[]));

-- HasOpenQuestion is whether a question in a chat still waits on a person.
-- name: HasOpenQuestion :one
select exists (select 1 from notifications
                where chat_id = @chat_id::text and login = @login
                  and kind = 'question' and read_at is null)::bool;

-- ResolveQuestions closes every open question in a conversation: it heard from somebody, where
-- it lives, in the chat or from the inbox, or the task that asked ended. It returns how many it
-- closed.
-- name: ResolveQuestions :execrows
update notifications set read_at = now()
 where kind = 'question' and read_at is null
   and chat_id in (select id from chats where source_key = @source_key);

-- ListNotifications is a person's inbox, newest first, with the chat's title for the toast and,
-- for a Linear ticket's conversation, the ticket's identifier and title.
-- A notification for a chat they can no longer open is left out rather than deleted: access
-- can come back, and the row is harmless. A reminder set on the Reminders page has no chat
-- (0061), and is always its owner's. A review request names its pull request's conversation when
-- there is one this person may open (0064).
-- name: ListNotifications :many
select n.id, n.login, n.kind, coalesce(n.chat_id, c.id, '')::text as chat_id, n.seq, n.actor,
       n.created_at, n.read_at, n.detail,
       coalesce(c.title, '')::text as chat_title,
       coalesce(c.origin, '')::text as chat_origin,
       coalesce(n.reminder_id, '')::text as reminder_id,
       coalesce(n.pull_repo, '')::text as pull_repo,
       coalesce(n.pull_number, 0)::int as pull_number,
       coalesce(li.identifier, '')::text as linear_identifier,
       coalesce(li.title, '')::text as linear_title
  from notifications n
  left join chats c on c.id = coalesce(n.chat_id, (
    select p.id from chats p
     where n.kind = 'review' and p.source_key = 'github:' || n.pull_repo || '#' || n.pull_number
       and chat_role(p.id, @login::text) <> ''))
  left join linear_issues li on li.source_key = c.source_key
 where n.login = @login
   and (not @unread_only::bool or n.read_at is null)
   and (n.chat_id is null or chat_role(c.id, @login::text) <> '')
 order by n.id desc
 limit @page_limit::int;

-- MarkNotificationsRead marks some, or with all set every one, of a person's notifications.
-- "Every one" leaves an open question and a review request alone: they wait for the person to
-- act, and only that or being dismissed by its id closes one (0051, 0064).
-- name: MarkNotificationsRead :execrows
update notifications set read_at = now()
 where login = @login and read_at is null
   and ((@mark_all::bool and kind not in ('question', 'review')) or id = any(@ids::bigint[]));

-- MemberProfile is one Podium person's name and picture, from whichever of their accounts
-- says so — the share dialog's owner row.
-- name: MemberProfile :one
select
  coalesce((select i.display_name from identities i
             where i.login = @login::text and i.display_name <> ''
             order by (i.provider = 'web') desc, i.verified_at desc limit 1), '')::text as name,
  coalesce((select i.avatar_url from identities i
             where i.login = @login::text and i.avatar_url <> ''
             order by i.verified_at desc limit 1), '')::text as avatar;
