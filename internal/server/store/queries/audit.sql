-- name: AppendAudit :one
insert into audit_log (actor, action, subject, details)
values (@actor, @action, @subject, @details)
returning *;

-- name: ListAudit :many
select * from audit_log
where (@action::text = '' or action = @action::text)
  and (@subject::text = '' or subject = @subject::text)
order by id desc
limit @row_limit::int;

-- name: ListAuditPage :many
select * from audit_log
where (cardinality(@prefixes::text[]) = 0
       or exists (select 1 from unnest(@prefixes::text[]) p where starts_with(action, p)))
  and (@actor::text = '' or actor = @actor::text)
  and (@subject::text = '' or subject = @subject::text)
  and (@before_id::bigint = 0 or id < @before_id::bigint)
order by id desc
limit @row_limit::int;
