-- Reminders (docs/agent.md, "Reminders"): something a person asked to be told once, at one
-- moment. A routine recurs and is a model turn every time; a reminder fires once, and a nudge
-- costs nothing: a line in the conversation it was set in, and an item in the owner's inbox.
--
-- A reminder set in a conversation (a web chat, a Slack thread, a Linear issue) remembers the
-- conversation's chat and the source and ref its line is posted through. One set on the
-- Reminders page has no conversation: it goes to the inbox, and to a Slack direct message when
-- the owner asked for one.
create table if not exists reminders (
  id            text        primary key,
  owner_login   text        not null,
  note          text        not null,
  -- nudge says the note; followup says it and starts the assistant on it, in its conversation.
  mode          text        not null default 'nudge' check (mode in ('nudge', 'followup')),
  due_at        timestamptz not null,
  -- timezone is the one the owner gave the time in, to say it back to them in.
  timezone      text        not null default 'UTC',
  chat_id       text        references chats (id) on delete cascade,
  source_kind   text        not null default '',
  ref           text        not null default '',
  slack_dm      boolean     not null default false,
  status        text        not null default 'pending'
                check (status in ('pending', 'fired', 'cancelled', 'failed')),
  -- failure is why a reminder that could not be delivered was given up on.
  failure       text        not null default '',
  -- claimed_until is the delivery a conductor is making: another leaves the row alone until
  -- it passes, and takes it up again if the one making it died.
  claimed_until timestamptz,
  fired_at      timestamptz,
  -- turn_id is the turn a follow-up started, which its spend is counted by.
  turn_id       text        references turns (id) on delete set null,
  created_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now(),
  -- A conversation is a chat with a source and a ref to post through, or nothing at all.
  constraint reminders_conversation_check
    check ((chat_id is null) = (source_kind = '' and ref = '')),
  -- A follow-up is a turn, and a turn needs a conversation.
  constraint reminders_followup_check check (chat_id is not null or mode = 'nudge')
);
create index if not exists reminders_due_idx on reminders (due_at) where status = 'pending';
create index if not exists reminders_owner_idx on reminders (owner_login, due_at desc);
create index if not exists reminders_chat_idx on reminders (chat_id) where status = 'pending';
create index if not exists reminders_turn_idx on reminders (turn_id) where turn_id is not null;

-- The inbox learns one more kind, the only one that may have no chat: a reminder set on the
-- Reminders page. Each reminder is in its owner's inbox once, however often its delivery is
-- attempted.
alter table notifications alter column chat_id drop not null;
alter table notifications add column if not exists reminder_id text references reminders (id) on delete cascade;
alter table notifications drop constraint if exists notifications_kind_check;
alter table notifications add constraint notifications_kind_check
  check (kind in ('share', 'mention', 'routine', 'question', 'reminder'));
alter table notifications drop constraint if exists notifications_chat_check;
alter table notifications add constraint notifications_chat_check
  check (chat_id is not null or kind = 'reminder');
create unique index if not exists notifications_reminder_once_idx
  on notifications (reminder_id) where kind = 'reminder';
