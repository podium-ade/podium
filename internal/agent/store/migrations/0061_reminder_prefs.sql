-- reminder_prefs is how one person wants to be told of their reminders, beyond the inbox and
-- the conversation each was set in (docs/agent.md, "Reminders"). One row per person; no row is
-- the default, which is the inbox and the conversation alone.
--
--   * slack_dm: every reminder of theirs is sent to them as a Slack direct message too, as one
--     set on the Reminders page with "Also send it to me on Slack" is. A reminder set in a
--     Slack thread is said there already, and is not sent again.
create table if not exists reminder_prefs (
  login      text        primary key,
  slack_dm   boolean     not null default false,
  updated_at timestamptz not null default now()
);
