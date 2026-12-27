-- name: ListRoles :many
select r.*, (select count(*) from user_roles ur where ur.role_id = r.id)::int as member_count
  from roles r
 order by lower(r.name);

-- name: GetRole :one
select * from roles where id = @id;

-- name: InsertRole :one
insert into roles (id, name, description, permissions, created_by, updated_by)
values (@id, @name, @description, @permissions, @actor, @actor)
returning *;

-- name: UpsertRole :one
insert into roles (id, name, description, permissions, created_by, updated_by)
values (@id, @name, @description, @permissions, @actor, @actor)
on conflict (id) do update
  set name = excluded.name,
      description = excluded.description,
      permissions = excluded.permissions,
      updated_by = excluded.updated_by,
      updated_at = now()
returning *;

-- name: UpdateRole :one
update roles
   set name = @name, description = @description, permissions = @permissions,
       updated_by = @actor, updated_at = now()
 where id = @id
returning *;

-- name: DeleteRole :execrows
delete from roles where id = @id;

-- name: ListUserRoleGrants :many
select login, role_id from user_roles order by login, role_id;

-- name: ListRoleIDsForLogin :many
select role_id from user_roles where login = @login order by role_id;

-- name: PermissionsForLogin :many
-- The member row (when the organization has set one) and every custom role the login holds.
select r.id, r.permissions
  from roles r
 where r.id = 'member'
    or r.id in (select ur.role_id from user_roles ur where ur.login = @login);

-- name: DeleteUserRoles :exec
delete from user_roles where login = @login;

-- name: InsertUserRole :exec
insert into user_roles (login, role_id, granted_by) values (@login, @role_id, @actor)
on conflict (login, role_id) do nothing;

-- name: ListRestrictedPlaybooks :many
select playbook from playbook_access order by playbook;

-- name: ListRolePlaybooks :many
select role_id, playbook, level from role_playbooks order by playbook, role_id;

-- name: RestrictPlaybook :exec
insert into playbook_access (playbook, updated_by) values (@playbook, @actor)
on conflict (playbook) do update set updated_by = excluded.updated_by, updated_at = now();

-- name: OpenPlaybook :exec
delete from playbook_access where playbook = @playbook;

-- name: DeletePlaybookGrants :exec
delete from role_playbooks where playbook = @playbook;

-- name: InsertPlaybookGrant :exec
insert into role_playbooks (role_id, playbook, level) values (@role_id, @playbook, @level)
on conflict (role_id, playbook) do update set level = excluded.level;

-- name: PlaybookGrantsForLogin :many
-- What the custom roles a login holds give, playbook by playbook.
select rp.playbook, rp.level
  from role_playbooks rp
  join user_roles ur on ur.role_id = rp.role_id
 where ur.login = @login;
