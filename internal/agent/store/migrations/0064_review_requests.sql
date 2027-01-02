-- A pull request somebody asked this person, by name, to review is in their inbox until they
-- review it, the request is taken back or the pull request closes (docs/agent.md, "Reviews asked
-- of you"). actor is the GitHub login that asked and detail the pull request's title. It has no
-- chat_id: whether Podium has the pull request's conversation, and whether this person may open
-- it, is read when the inbox is listed.
alter table notifications add column if not exists pull_repo text;
alter table notifications add column if not exists pull_number integer;

alter table notifications drop constraint if exists notifications_kind_check;
alter table notifications add constraint notifications_kind_check
  check (kind in ('share', 'mention', 'routine', 'question', 'reminder', 'review'));
alter table notifications drop constraint if exists notifications_chat_check;
alter table notifications add constraint notifications_chat_check
  check (chat_id is not null or kind in ('reminder', 'review'));
alter table notifications drop constraint if exists notifications_pull_check;
alter table notifications add constraint notifications_pull_check
  check (kind <> 'review' or (pull_repo is not null and pull_number is not null));

-- One open request per person and pull request. pull_repo leads, because a pull request that
-- closes closes everybody's.
create unique index if not exists notifications_review_open_idx
  on notifications (pull_repo, pull_number, login) where kind = 'review' and read_at is null;
