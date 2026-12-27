-- Who outside Podium may run a playbook, and as whom (docs/security.md). Somebody outside
-- Podium is a Slack or Linear speaker who is not a Podium person, whom the organization's
-- identity policy answers. By default (outsiders = '') they run the open playbooks as Podium,
-- which is what they did before this setting. A playbook can instead refuse them ('refuse'),
-- or let them run it even when it is restricted, as Podium ('podium') or as a service account
-- ('service', outsider_run_as), whose roles, connected accounts and secrets the run then uses.
--
-- A playbook_access row is now any playbook with a rule: restricted, or with an outsider
-- setting, or both. Existing rows are all restricted ones.
alter table playbook_access add column if not exists restricted boolean not null default true;
alter table playbook_access add column if not exists outsiders text not null default ''
  check (outsiders in ('', 'refuse', 'podium', 'service'));
-- A service account deleted from under a rule leaves the rule refusing outsiders: 'service'
-- with no account to run as is read as 'refuse'.
alter table playbook_access add column if not exists outsider_run_as text
  references service_accounts (login) on delete set null;
