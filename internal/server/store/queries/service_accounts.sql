-- name: ListServiceAccounts :many
select * from service_accounts order by name;

-- name: GetServiceAccount :one
select * from service_accounts where login = @login;

-- name: InsertServiceAccountUser :exec
insert into users (login, display_name, roles, last_seen_at)
values (@login, @display_name, '{}', now());

-- name: InsertServiceAccount :one
insert into service_accounts (login, name, description, owner, created_by, updated_by)
values (@login, @name, @description, @owner, @created_by, @created_by)
returning *;

-- name: UpdateServiceAccount :one
update service_accounts
   set description = @description, owner = @owner, updated_by = @updated_by, updated_at = now()
 where login = @login
returning *;

-- name: DeleteServiceAccountUser :execrows
-- Deleting the users row takes the service_accounts row and the role grants with it.
delete from users u
 where u.login = @login
   and exists (select 1 from service_accounts sa where sa.login = u.login);

-- name: DeletePersonalSecretsOf :execrows
delete from secrets where scope = 'personal' and owner = @owner;

-- name: DeleteSessionsOf :exec
delete from sessions where login = @login;

-- name: IsServiceAccount :one
select exists (select 1 from service_accounts where login = @login);
