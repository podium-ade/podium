-- Roles a deployment defines for itself (internal/access). users.roles keeps the built-in
-- owner, admin and member; a row here is a role on top of those, and a person may hold any
-- number of them. What a person may do is the highest level any of their roles gives each
-- area, so a role only ever adds.
--
-- id 'member' is the one built-in role stored here: its permissions are what everybody
-- signed in gets, and the organization may change them. Until somebody does, there is no
-- row and the code's default applies, so this migration has nothing to seed. Owner and
-- admin hold everything and are never stored.
--
-- permissions is {"area": "view" | "edit"}; an area left out is none. The catalog is closed
-- in code (access.Catalog) and checked there, not here, so a new area needs no migration.
create table if not exists roles (
  id          text        primary key,
  name        text        not null check (char_length(name) between 1 and 40),
  description text        not null default '' check (char_length(description) <= 200),
  permissions jsonb       not null default '{}'::jsonb,
  created_by  text        not null default '',
  created_at  timestamptz not null default now(),
  updated_by  text        not null default '',
  updated_at  timestamptz not null default now()
);

-- Two roles a person cannot tell apart on the Members screen are one role too many.
create unique index if not exists roles_name_lower_idx on roles (lower(name));

-- Who holds which custom role. Deleting a role, or a user, takes the grant with it.
create table if not exists user_roles (
  login      text        not null references users (login) on delete cascade,
  role_id    text        not null references roles (id) on delete cascade,
  granted_by text        not null default '',
  granted_at timestamptz not null default now(),
  primary key (login, role_id)
);

create index if not exists user_roles_role_idx on user_roles (role_id);
