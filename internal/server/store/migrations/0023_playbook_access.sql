-- Which playbooks a person may run (internal/access, docs/security.md). A playbook with no
-- row here is open to everybody signed in, which is every playbook until an admin restricts
-- one. A row restricts it to the roles role_playbooks names, and to owners and admins, who
-- may run every playbook.
--
-- Playbooks are the conductor's (profile/playbooks/*.yaml); this is keyed by name and
-- references nothing, because a playbook file is not a row this database knows. Restricting a
-- playbook that is later deleted leaves a row that restricts nothing; recreating one of that
-- name restricts it again, which is the safe way round.
create table if not exists playbook_access (
  playbook   text        primary key check (char_length(playbook) between 1 and 200),
  updated_by text        not null default '',
  updated_at timestamptz not null default now()
);

-- use runs the playbook and sees its chats, tasks and artifacts; edit also changes it. A
-- role may name a playbook that is not restricted: the grant waits there and applies the
-- moment somebody restricts it.
create table if not exists role_playbooks (
  role_id  text not null references roles (id) on delete cascade,
  playbook text not null check (char_length(playbook) between 1 and 200),
  level    text not null check (level in ('use', 'edit')),
  primary key (role_id, playbook)
);

create index if not exists role_playbooks_playbook_idx on role_playbooks (playbook);

-- The playbook a task ran, as the conductor named it when it created the task. Empty for a
-- task somebody submitted themselves, and for every task from before this column: those are
-- nobody's playbook, and tasks:view sees them.
alter table tasks add column if not exists playbook text not null default '';

create index if not exists tasks_playbook_idx on tasks (playbook) where playbook <> '';
