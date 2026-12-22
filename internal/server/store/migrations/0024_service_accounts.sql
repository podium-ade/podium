-- Service accounts (docs/security.md): identities that are not people. A playbook can run as
-- one, and it holds custom roles, connected accounts and personal secrets of its own, all keyed
-- by its login the way a person's are. It cannot sign in: CreateSession refuses its login, and
-- the login, service:<name>, is not an address Google can return.
--
-- The users row is what user_roles, sessions and the audit log already reference; this row is
-- what makes it a service account rather than a person. Deleting the users row deletes both.
create table if not exists service_accounts (
  login       text        primary key references users (login) on delete cascade
                          check (login = 'service:' || name),
  name        text        not null unique check (name ~ '^[a-z][a-z0-9-]{1,39}$'),
  description text        not null default '' check (char_length(description) <= 200),
  owner       text        not null references users (login),
  created_by  text        not null default '',
  created_at  timestamptz not null default now(),
  updated_by  text        not null default '',
  updated_at  timestamptz not null default now()
);

create index if not exists service_accounts_owner_idx on service_accounts (owner);
