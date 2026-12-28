-- What the shared memory could not take yet (0060).

-- name: QueueMemoryRetain :exec
insert into memory_retains (turn_id, item) values (@turn_id, @item)
on conflict (turn_id) do update set item = excluded.item, next_at = now();

-- ClaimMemoryRetain takes the row that has been due longest. Pushing next_at out by the lease is
-- what keeps a second conductor off a row in flight, the wait before a failed one is tried
-- again, and what puts a row the engine always refuses behind the others.
-- name: ClaimMemoryRetain :one
update memory_retains r
   set next_at = now() + make_interval(secs => @lease_seconds::double precision)
 where r.turn_id = (
   select turn_id from memory_retains
    where next_at <= now()
    order by next_at
    limit 1
    for update skip locked
 )
returning r.turn_id, r.item;

-- name: DeleteMemoryRetain :exec
delete from memory_retains where turn_id = @turn_id;

-- name: ExpireMemoryRetains :execrows
delete from memory_retains where created_at < now() - make_interval(secs => @max_age_seconds::double precision);
